# First, before anything else imports a secret or opens a socket. A placeholder
# that gets as far as serving traffic is signing tokens anyone holding the same
# public example can forge, so production refuses to start rather than start
# wrongly. Development is untouched.
from app.secret_validation import enforce as _enforce_secrets

_enforce_secrets()

from app import cache, external_data
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from prometheus_fastapi_instrumentator import Instrumentator
from app.rate_limit import limiter, rate_limit_handler, SlowAPIMiddleware, RateLimitExceeded
from app.logging_config import setup_logging
from app.middleware import MetricsMiddleware, METRICS
from app.validators import ProjectInput, binary_probability
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse
import pickle, numpy as np, math, os, json, logging, shap
import pandas as pd
from datetime import datetime
import platform
import re
import torch
import torch.nn as tnn
import warnings
from app.routes import map_russia
# import sqlite3  # replaced by SQLAlchemy
import csv
import sentry_sdk

warnings.filterwarnings("ignore", message="X does not have valid feature names")
warnings.filterwarnings("ignore", message="X has feature names, but")

from app.schemas import ProjectInput as Project, GHGInput
from app.api import evaluate as evaluate_api
from app.api import predict as predict_api
from app.api import admin_retrain_log
from app.api import analytics as analytics_api
from app.api import system as system_api
from app.api import infra as infra_api
from app.api import explain as explain_api
from app.api import calibration as calibration_api
from app.api import scheduler_routes
from app.api import webhooks as webhooks_api
from app.api import status_page as status_page_api
from app.api import drift_monitor
from app.api import ab_comparison as ab_comparison_api
from app.api import compliance as compliance_api
from app.api import rag_api
from app.api import sentinel_api
from app.api import map_data as map_api
from app.api import predict_v2 as predict_v2_api
from app.ml.routes import router as ml_v2_router
from app.api import reports as reports_api
logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
logger = logging.getLogger("sora")

from app.paths import data_dir

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT_DIR = os.path.dirname(BASE_DIR)
DB_PATH = os.path.join(data_dir(), "history.db")
PRED_LOG = os.path.join(data_dir(), "predictions_log.csv")


def get_db():
    """SQLAlchemy session generator (use as dependency or context manager)."""
    from app.database import SessionLocal
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def get_db_sync():
    """Non-generator version for direct use (not as FastAPI Depends)."""
    from app.database import SessionLocal
    return SessionLocal()


def _type_check_applies(engine):
    """Types are compared on PostgreSQL, and only there.

    SQLite is the suite's database, and it stores what it is given: `VARCHAR(50)`
    round-trips, but its type affinity means a length is never enforced, so a
    mismatch there says nothing about production. PostgreSQL is where a length,
    a precision or an enum actually rejects a value, so that is where the deeper
    contract is checked -- and the reduced one is what SQLite gets.
    """
    return engine.dialect.name == "postgresql"


def _compile_type(type_, engine):
    """For the message. Never for the decision -- see _type_is_compatible."""
    if type_ is None:
        return None
    try:
        return type_.compile(dialect=engine.dialect)
    except Exception:
        return None


def _type_family(type_):
    import sqlalchemy as sa

    # Uuid first: the ORM declares `sa.Uuid`, PostgreSQL reflects `UUID`, and
    # their class names differ although the column is the same. SQLite has no
    # UUID type and stores `sa.Uuid` as CHAR(32), which reflects as a String;
    # that pairing is accepted in _type_is_compatible rather than here, so a
    # real string column is never mistaken for a UUID on PostgreSQL.
    if isinstance(type_, sa.Uuid):
        return "Uuid"
    for base in (sa.String, sa.Boolean, sa.Integer, sa.Float, sa.Numeric,
                 sa.DateTime, sa.Date, sa.Time, sa.LargeBinary, sa.JSON):
        if isinstance(type_, base):
            return base.__name__
    return type_.__class__.__name__


def _type_is_compatible(model_type, db_type):
    """Compatibility, not equality. Equality refuses correct databases.

    Measured against a canonical PostgreSQL schema built by the migrations
    themselves: comparing rendered types flagged **42 columns** -- 40 of them
    artefacts of the comparison, 2 genuine drift. The 40 look like --

        FLOAT          vs DOUBLE PRECISION   the same PostgreSQL type
        VARCHAR(50)    vs VARCHAR            a column the DDL left unbounded

    Strict equality would therefore have refused to start on every correct
    production database. It also refuses a widening -- VARCHAR(50) to
    VARCHAR(100) -- which is exactly the compatible change a rolling deploy
    makes while the old version is still running.

    So: same family, and the database no narrower than the models. Under that
    relation 40 of the 42 vanish and 2 remain, both genuine.
    """
    if (_type_family(model_type) == "Uuid" and _type_family(db_type) == "String"
            and getattr(db_type, "length", None) == 32):
        return True  # SQLite's storage of sa.Uuid
    if _type_family(model_type) != _type_family(db_type):
        return False

    model_length = getattr(model_type, "length", None)
    db_length = getattr(db_type, "length", None)
    # db_length None means unbounded, which is never narrower.
    if model_length is not None and db_length is not None and db_length < model_length:
        return False

    for attribute in ("precision", "scale"):
        declared = getattr(model_type, attribute, None)
        actual = getattr(db_type, attribute, None)
        if declared is not None and actual is not None and actual < declared:
            return False

    # Timezone is not a width, and a naive column cannot hold what an aware one
    # does. The two surviving disagreements above are exactly this.
    model_tz = getattr(model_type, "timezone", None)
    db_tz = getattr(db_type, "timezone", None)
    if model_tz is not None and db_tz is not None and model_tz != db_tz:
        return False

    return True


def assert_schema_ready(engine=None):
    """Alembic owns the schema. The application checks it and does not build it.

    This used to be `init_db()`, which called `Base.metadata.create_all()` at
    import time. That made importing the application a schema-changing act -- for
    a web worker, the scheduler, a CLI, or a test collection run alike -- and it
    quietly papered over a database that migrations had left incomplete, which is
    exactly how four tables came to have no migration at all (issue #51).

    So the application now reads and refuses. A missing table is a provisioning
    fault, and the deploy that skipped `alembic upgrade head` is the thing to fix;
    creating it here would hide that from whoever needs to know.

    It checks **columns as well as tables**. Names alone are not the contract: a
    schema left behind by an older revision has every table this application
    expects, passes a name-only check, starts, and then fails on the first query
    naming a column added since -- at request time, to a user, instead of at
    startup, to the deploy.

    Columns rather than the recorded Alembic revision, because a revision number
    says what was *run*, not what is *there*. A hand-edited table or a migration
    that failed halfway leaves the version row untouched and the schema wrong,
    which is exactly the case worth catching. The revision is also not available
    without reading the migration graph at runtime.

    What it checks, and what it does not -- stated rather than left to be
    discovered. The depth depends on the dialect, because SQLite is the suite's
    database and must not set the contract production is held to:

        everywhere       every model table exists
                         every model column exists
                         nullability agrees, in both directions

        PostgreSQL too   the column type is compatible: same family, and the
                         database no narrower in length, precision or scale.
                         Enum *labels* are not compared -- sa.Enum lands in the
                         String family, so a database enum missing a label
                         passes

        still unchecked  indexes, constraints, triggers, rules, row-level
                         security, and anything extra

    Nullability is checked in both directions and a server default on the
    *database* side does not excuse it. A default applies only to a column the
    statement omits, and whether the statement omits it depends on the mapping,
    not on the database -- measured:

        mapped column without server_default   INSERT names it, sends NULL,
                                               so the default never applies
        mapped column with server_default      INSERT omits it, the default
                                               does apply

    None of the models here declare `server_default`, so on this codebase the
    column is always named and a database-side default is never reached. That is
    a fact about these mappings, not about SQLAlchemy in general.

    The reverse direction -- nullable in the database, NOT NULL in the models --
    lets reads return None where the models say they cannot.

    Not a claim that these are the only things that break a write. A type, a
    length, an enum, a constraint or a trigger will too; the unchecked list above
    is a real gap, and the migration-time check in f2c9a1d47b30 is what covers
    indexes, constraints, triggers, rules and row-level security on PostgreSQL.

    Deliberately no environment variable to switch this off. An escape hatch would
    be used, and the first time it is used is the moment the guarantee stops
    meaning anything.

    The `engine` argument exists so a test can point the check at a database it
    controls; startup passes nothing and gets the application's own.
    """
    from sqlalchemy import inspect

    from app.database import Base
    from app.database import engine as app_engine

    engine = engine or app_engine
    inspector = inspect(engine)
    present = set(inspector.get_table_names())

    faults = []
    for name, table in sorted(Base.metadata.tables.items()):
        if name not in present:
            faults.append("missing table: %s" % name)
            continue
        # Names alone are not the contract. A schema left behind by an older
        # revision has every table the application expects and is still wrong;
        # checking only names lets it start and fail later on the first query
        # that names a column added since.
        reflected = {c["name"]: c for c in inspector.get_columns(name)}
        for column in sorted(set(table.columns.keys()) - set(reflected)):
            faults.append("missing column: %s.%s" % (name, column))

        for column_name, model_column in sorted(table.columns.items()):
            found = reflected.get(column_name)
            if found is None:
                continue

            # Nullability, in both directions, and without excusing a server
            # default. A default only applies to a column the statement omits:
            # measured on PostgreSQL, `INSERT ... (note) VALUES (NULL)` against
            # `note text NOT NULL DEFAULT 'x'` still raises a not-null violation,
            # and code holding an optional column may pass None explicitly.
            db_nullable = bool(found.get("nullable", True))
            if db_nullable != bool(model_column.nullable):
                faults.append(
                    "%s.%s is %s in the database and %s in the models -- %s"
                    % (name, column_name,
                       "nullable" if db_nullable else "NOT NULL",
                       "nullable" if model_column.nullable else "NOT NULL",
                       "writes may fail" if not db_nullable else
                       "reads may return None where the models say they cannot"))

            # Types only where the comparison means something. Reflected types
            # are dialect-specific, so this compiles both sides with the engine's
            # own dialect rather than comparing across dialects -- which is what
            # would refuse a schema that is in fact correct.
            if _type_check_applies(engine) and found.get("type") is not None:
                if not _type_is_compatible(model_column.type, found["type"]):
                    faults.append(
                        "%s.%s is %s in the database and %s in the models"
                        % (name, column_name,
                           _compile_type(found["type"], engine),
                           _compile_type(model_column.type, engine)))

    if faults:
        raise RuntimeError(
            "the database does not match what the application expects (%d "
            "problem(s)):\n%s\n"
            "Run `alembic upgrade head` against this database. The application "
            "does not create or alter tables; migrations do."
            % (len(faults), "\n".join(faults))
        )


# `log_prediction` used to be here: the writer of the `predictions_log` table,
# with its own session and commit, swallowing every failure. It is now part of
# saving an evaluation, in app/services/evaluation_store.py, where the log row
# and the evaluation commit together or not at all.

# ===== APP =====


def _custom_unique_id(route):
    """Deterministic operationId: tag_name. Avoids duplicates across routers."""
    tag = (route.tags[0] if route.tags else "default")
    tag = tag.replace(" ", "_").replace("-", "_").replace("/", "_").lower()
    return tag + "_" + route.name

app = FastAPI(
    generate_unique_id_function=_custom_unique_id,
    swagger_ui_parameters={"defaultModelsExpandDepth": -1, "docExpansion": "list", "filter": True},
    redoc_url="/redoc",
    title="SORA.Earth AI Platform",
    version="2.0.0",
)

@app.middleware("http")
async def head_to_get(request, call_next):
    """Convert HEAD to GET internally, then return empty body (RFC 7231).

    Do NOT set Content-Length manually — it conflicts with the streamed
    body_iterator and causes 'Ru longer than
    Content-Length' in uvicorn. Let Starlette/Uvicorn compute it.
    """
    if request.method == "HEAD":
        request.scope["method"] = "GET"
        response = await call_next(request)
        from starlette.responses import Response as _Resp
        empty = _Resp(
            content=b"",
            status_code=response.status_code,
            headers=dict(response.headers),
            media_type=response.media_type,
        )
        if "content-length" in empty.headers:
            del empty.headers["content-length"]
        if "transfer-encoding" in empty.headers:
            del empty.headers["transfer-encoding"]
        return empty
    return await call_next(request)


origins = [
    "https://sora-earth.ru",
    "https://www.sora-earth.ru",
    "http://localhost:8081",
    "http://127.0.0.1:8081",
    "http://localhost:3000",
    "http://localhost:5173",
]

app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Sentry
if os.getenv("SENTRY_DSN"):
    from app.sentry_options import sentry_init_kwargs
    sentry_sdk.init(**sentry_init_kwargs())

# Logging
logger = setup_logging()

# Rate limiting
app.state.limiter = limiter
app.add_exception_handler(RateLimitExceeded, rate_limit_handler)
app.add_middleware(SlowAPIMiddleware)
app.add_middleware(MetricsMiddleware)

# /v1/ prefix support: rewrite path before routing
@app.middleware("http")
async def v1_prefix_rewrite(request, call_next):
    if request.url.path.startswith("/v1/") or request.url.path == "/v1":
        request.scope["path"] = request.scope["path"][3:] or "/"
        if "raw_path" in request.scope:
            rp = request.scope["raw_path"]
            if rp.startswith(b"/v1"):
                request.scope["raw_path"] = rp[3:] or b"/"
    return await call_next(request)

# Static
app.mount("/static", StaticFiles(directory=os.path.join(BASE_DIR, "static")), name="static")

# ===== MODELS =====
#
# The champion comes from `active` or from `seed`, whole (#191). Loading each
# file with its own open() is what made mixing possible: a model from one
# training run and a scaler from another produce predictions that are wrong in a
# way nothing downstream can detect — the features land in a space the model was
# not fitted on, the probabilities stay in [0, 1], and every check passes.
#
# recover() runs here, once, at process start. It is not on the prediction path.
from app.model_loader import Champion, load_champion

_champion = load_champion(recover_first=True)
rf_model = _champion.model
scaler = _champion.scaler
best_threshold = _champion.best_threshold
model_meta = _champion.meta
model_metrics = _champion.metrics

#: Provenance of the serving model, for /health. Never a path.
model_source = _champion.source

#: The loaded set as one object. `rf_model` and `model_source` are assigned one
#: after the other by `reload_champion`, so reading the two globals can pair a new
#: model with the old provenance. `champion.model is rf_model` says they agree.
champion = _champion


def model_identity(model, current) -> str:
    """What `predictions_log.model_version` records for a probability `model` computed.

    `current` is the champion read at the same moment as `model`. If they are not
    the same object -- a reload in progress, or a model swapped in by a test --
    the provenance of `model` is not known, and the row says so rather than
    borrowing the champion's. Never the old literal "v2.0".
    """
    if current is None or model is not current.model:
        return "unknown"
    source = current.source
    if source.source == "active" and source.run_id:
        identity = f"active:{source.run_id}"
    elif source.version:
        identity = f"{source.source}:{source.version}"
    else:
        return "unknown"
    # The column is String(50); a value that does not fit is not recorded cut short.
    return identity if len(identity) <= 50 else "unknown"

# Different models, not parts of the champion: they are not retrained, have no
# staged or active copy, and continue to load from the seed directory.
from app.paths import seed_dir as _seed_dir

with open(os.path.join(_seed_dir(), "xgb_model.pkl"), "rb") as f:
    xgb_model = pickle.load(f)
with open(os.path.join(_seed_dir(), "stacking_meta.pkl"), "rb") as f:
    stacking_meta = pickle.load(f)

ENS_PATH = os.path.join(ROOT_DIR, "models", "ensemble_model.pkl")
ensemble_model = None

# v2 stacking model
ensemble_model_v2_revision = None
try:
    import hashlib
    with open(os.path.join(ROOT_DIR, "models", "cat_encodings.json")) as _f:
        cat_encodings = json.load(_f)
    with open(os.path.join(ROOT_DIR, "models", "scaler_v2.pkl"), "rb") as _f:
        scaler_v2 = pickle.load(_f)
    _cal = os.path.join(ROOT_DIR, "models", "ensemble_model_v2_cal.pkl")
    _ens = os.path.join(ROOT_DIR, "models", "ensemble_model_v2.pkl")
    with open(_cal if os.path.exists(_cal) else _ens, "rb") as _f:
        ensemble_model_v2 = pickle.load(_f)
        # Bind shared predictions to the exact file loaded, once at startup.
        _f.seek(0)
        ensemble_model_v2_revision = hashlib.file_digest(_f, "sha256").hexdigest()
    FEATURE_COLS_V2 = ["budget","co2_reduction","social_impact","duration_months",
                       "budget_per_month","co2_per_dollar","efficiency_score",
                       "impact_ratio","budget_efficiency","category_enc","region_enc",
                       "country_gdp_per_capita"]
    logger.info("ensemble_model_v2 loaded OK (12 features incl country_gdp_per_capita)")
except Exception as _e:
    ensemble_model_v2 = None; scaler_v2 = None; FEATURE_COLS_V2 = []
    logger.warning(f"ensemble_model_v2 not loaded: {_e}")

# country -> GDP-per-capita lookup for the v2 model's country_gdp_per_capita feature
try:
    with open(os.path.join(ROOT_DIR, "models", "country_gdp.json")) as _f:
        COUNTRY_GDP = json.load(_f)
except Exception:
    COUNTRY_GDP = {"by_iso": {}, "by_name": {}, "median": 0.0}


def gdp_for_country(name):
    """Resolve a request's country/region string to a GDP-per-capita value.
    Tries the country short-name, then ISO code, then name->ISO via
    external_data.COUNTRY_ISO3; falls back to the dataset median."""
    median = COUNTRY_GDP.get("median", 0.0)
    if not name:
        return median
    by_name = COUNTRY_GDP.get("by_name", {})
    by_iso = COUNTRY_GDP.get("by_iso", {})
    if name in by_name:
        return by_name[name]
    if name in by_iso:
        return by_iso[name]
    try:
        from app.external_data import COUNTRY_ISO3
        iso = COUNTRY_ISO3.get(name)
        if iso and iso in by_iso:
            return by_iso[iso]
    except Exception:
        pass
    return median
if os.path.exists(ENS_PATH):
    with open(ENS_PATH, "rb") as f:
        ensemble_model = pickle.load(f)


class SoraNet(tnn.Module):
    def __init__(self):
        super().__init__()
        self.net = tnn.Sequential(
            tnn.Linear(9, 64), tnn.ReLU(), tnn.BatchNorm1d(64), tnn.Dropout(0.3),
            tnn.Linear(64, 32), tnn.ReLU(), tnn.BatchNorm1d(32), tnn.Dropout(0.2),
            tnn.Linear(32, 16), tnn.ReLU(), tnn.Linear(16, 1), tnn.Sigmoid(),
        )

    def forward(self, x):
        return self.net(x)


NN_PATH = os.path.join(ROOT_DIR, "models", "pytorch_mlp.pth")


def load_neural_network(path):
    """A network whose weights came from `path`, or None. Never a network without them.

    This used to construct `SoraNet()` unconditionally and load weights only if
    the file existed (#320). `pytorch_mlp.pth` is in neither Git nor the image,
    so the network kept torch's random initialisation everywhere — a different
    one in every worker, since nothing seeds torch — and was served as a
    prediction while every indicator checked `is not None` and said loaded.

    None is the whole contract: every consumer tests for it, and the network is
    optional, so its absence degrades those routes rather than the application.
    A file that exists but cannot be loaded is treated the same way; it used to
    raise at import and take the process down.
    """
    if not os.path.exists(path):
        logger.warning("neural network weights not found; /predict/neural will answer 503")
        return None
    network = SoraNet()
    try:
        network.load_state_dict(torch.load(path, map_location="cpu", weights_only=True))
    except Exception as exc:
        logger.warning("neural network weights could not be loaded (%s); /predict/neural will answer 503",
                       type(exc).__name__)
        return None
    network.eval()
    return network


nn_model = load_neural_network(NN_PATH)

logger.info("SORA.Earth AI Platform started")

champion.explainer = shap.TreeExplainer(champion.model)
explainer_shap = champion.explainer

# ===== SHARED FUNCTIONS =====
FEATURE_COLS = ["budget", "co2_reduction", "social_impact", "duration_months", "budget_per_month", "co2_per_dollar", "efficiency_score", "year", "quarter"]

FEATURE_COLS_BASE = ["budget", "co2_reduction", "social_impact", "duration_months", "budget_per_month", "co2_per_dollar", "impact_per_month"]

# `log_evaluation` used to be wrapped here for `calculate_esg` to call. The
# call is gone (#258) -- a scoring function does not keep a journal -- and no
# module imported this wrapper, so it went with it. `app/api/evaluate.py`
# imports the real one from `app.mlflow_tracking` directly.


def make_features(data, *, feature_scaler=None):
    """Returns 9-feature DataFrame consistent with retrain feature_cols."""
    from datetime import datetime as _dt
    from app.scales import social_impact_to_model

    # Convert API scale (0-10) to model scale (0-100) once
    social_model = social_impact_to_model(data.social_impact)

    budget_per_month = data.budget / max(data.duration_months, 1)
    co2_per_dollar = data.co2_reduction / max(data.budget, 1) * 1000
    efficiency_score = (data.co2_reduction * social_model) / max(data.duration_months, 1)
    year = _dt.utcnow().year
    quarter = (_dt.utcnow().month - 1) // 3 + 1

    df9 = pd.DataFrame(
        [[
            data.budget,
            data.co2_reduction,
            social_model,
            data.duration_months,
            budget_per_month,
            co2_per_dollar,
            efficiency_score,
            year,
            quarter,
        ]],
        columns=[
            "budget",
            "co2_reduction",
            "social_impact",
            "duration_months",
            "budget_per_month",
            "co2_per_dollar",
            "efficiency_score",
            "year",
            "quarter",
        ],
    )

    transform = scaler if feature_scaler is None else feature_scaler
    scaled = pd.DataFrame(transform.transform(df9), columns=df9.columns)
    return scaled[FEATURE_COLS]

def make_features_xgb(data):
    """7-feature unscaled DataFrame for legacy XGBoost."""
    from app.scales import social_impact_to_model

    # Convert API scale (0-10) to model scale (0-100) once
    social_model = social_impact_to_model(data.social_impact)

    budget_per_month = data.budget / max(data.duration_months, 1)
    co2_per_dollar = data.co2_reduction / max(data.budget, 1) * 1000
    impact_per_month = social_model / max(data.duration_months, 1)
    return pd.DataFrame(
        [[data.budget, data.co2_reduction, social_model,
          data.duration_months, budget_per_month, co2_per_dollar,
          impact_per_month]],
        columns=FEATURE_COLS_BASE,
    )

def make_features_base(data):
    """Alias for make_features (9 features)."""
    return make_features(data)

def make_features_v2_raw(data, category: str = "Solar Energy", region: str = "Europe"):
    """Build unscaled v2 features in FEATURE_COLS_V2 order.

    Returns the unscaled 1-row DataFrame, in FEATURE_COLS_V2 order, that the
    served v2 ensemble sees after scaler_v2.
    """
    from app.scales import social_impact_to_model

    # Convert API scale (0-10) to model scale (0-100) once
    social_model = social_impact_to_model(data.social_impact)

    bpm = data.budget / max(data.duration_months, 1)
    c2d = data.co2_reduction / max(data.budget, 1) * 1000
    eff = (data.co2_reduction * social_model) / max(data.duration_months, 1)
    ir  = social_model / max(data.co2_reduction, 1)
    be  = data.co2_reduction / max(bpm, 1)
    c_enc = cat_encodings.get("category", {}).get(category, 0.5)
    r_enc = cat_encodings.get("region", {}).get(region, 0.5)
    gdp = gdp_for_country(region)  # `region` carries the request's country (aliased)
    row = [[data.budget, data.co2_reduction, social_model, data.duration_months,
            bpm, c2d, eff, ir, be, c_enc, r_enc, gdp]]
    return pd.DataFrame(row, columns=FEATURE_COLS_V2)


def make_features_v2(data, category: str = "Solar Energy", region: str = "Europe"):
    if scaler_v2 is None:
        return make_features(data)
    df = make_features_v2_raw(data, category, region)
    return pd.DataFrame(scaler_v2.transform(df), columns=FEATURE_COLS_V2)


# COUNTRIES moved to app/countries.py - the single source of truth for
# supported countries. Imported here so existing `from app.main import COUNTRIES`
# continues to work.
from app.countries import COUNTRIES

REGIONAL_FACTORS = {
    "Europe": {"env_mult": 1.1, "soc_mult": 1.05, "eco_mult": 1.0, "renewable_bonus": 0.05},
    "North America": {"env_mult": 1.0, "soc_mult": 1.0, "eco_mult": 1.1, "renewable_bonus": 0.03},
    "South America": {"env_mult": 1.15, "soc_mult": 0.9, "eco_mult": 0.85, "renewable_bonus": 0.08},
    "Asia": {"env_mult": 0.9, "soc_mult": 0.95, "eco_mult": 1.05, "renewable_bonus": 0.02},
    "Africa": {"env_mult": 1.2, "soc_mult": 0.85, "eco_mult": 0.75, "renewable_bonus": 0.1},
    "Oceania": {"env_mult": 1.05, "soc_mult": 1.1, "eco_mult": 1.0, "renewable_bonus": 0.06},
    "Middle East": {"env_mult": 0.85, "soc_mult": 0.9, "eco_mult": 1.15, "renewable_bonus": 0.01},
}


def _esg_components(budget, co2_reduction, social_impact, cb, rf):
    """Pure helper computing the three ESG sub-scores.

    Args:
        budget: Project budget in USD
        co2_reduction: CO2 reduction in t/yr
        social_impact: Social impact score (0-10)
        cb: Country benchmark dict with keys co2_per_capita, renewable_share, hdi, gdp_per_capita
        rf: Regional factors dict with keys env_mult, soc_mult, eco_mult

    Returns:
        (score_env, score_soc, score_eco): Three scores in [0, 1]
    """
    c_co2 = float(cb.get("co2_per_capita", 4.7))
    c_ren = float(cb.get("renewable_share", 28.3))
    c_hdi = float(cb.get("hdi", 0.739))
    c_gdp = float(cb.get("gdp_per_capita", 20000))

    co2_norm = min(co2_reduction / 500.0, 1.0)
    country_env = max(0.0, min(1.0, (c_ren / 100.0) * 0.6 + max(0, 15 - c_co2) / 15.0 * 0.4))
    score_env = min((0.55 * co2_norm + 0.45 * country_env) * rf["env_mult"], 1.0)

    country_soc = max(0.4, min(1.0, c_hdi))
    score_soc = min(social_impact / 10.0 * country_soc * rf["soc_mult"], 1.0)

    gdp_pivot = max(20000.0, min(c_gdp, 80000.0))
    budget_ratio = budget / gdp_pivot
    sig = 1.0 / (1.0 + math.exp(-2.5 * (budget_ratio - 2.0)))
    gdp_bonus = 0.10 * math.tanh((c_gdp - 20000) / 30000)
    score_eco = max(0.0, min(0.85, sig * 0.9 * rf["eco_mult"] + gdp_bonus))

    return (score_env, score_soc, score_eco)


def _project_scores(project, region_name: str, calculation_context_out=None):
    """Apply the shared ESG formula and optionally record its calculation context."""
    rf = dict(REGIONAL_FACTORS.get(region_name, REGIONAL_FACTORS["Europe"]))
    try:
        from app.country_benchmarks import BENCHMARKS, GLOBAL_AVG, RETRIEVED, SOURCES
        country_key = getattr(project, "region", None) or "Global Average"
        cb = dict(BENCHMARKS.get(country_key, GLOBAL_AVG) if BENCHMARKS else GLOBAL_AVG)
    except Exception:
        BENCHMARKS = {}
        country_key = "Global Average"
        cb = {"co2_per_capita": 4.7, "renewable_share": 28.3, "hdi": 0.739, "gdp_per_capita": 20000}
        RETRIEVED = None
        SOURCES = {}

    from app.services.evaluation_provenance import project_duration_factor
    duration_factor = project_duration_factor(project.duration_months)

    if calculation_context_out is not None:
        from app.services.evaluation_provenance import CO2_PER_PERSON_YEAR_UNIT
        units = {
            "co2_per_capita": CO2_PER_PERSON_YEAR_UNIT,
            "renewable_share": "% electricity output",
            "hdi": "index 0-1",
            "gdp_per_capita": "current USD/person",
        }
        values = []
        # The global constants have no per-indicator attribution in this catalogue.
        has_country = country_key in BENCHMARKS
        for indicator in ("co2_per_capita", "renewable_share", "hdi", "gdp_per_capita"):
            source = SOURCES.get(indicator, {}) if has_country else {}
            origin = source.get("country_sources", {}).get(country_key, source.get("source"))
            period = source.get("country_years", {}).get(country_key) or source.get("year") or source.get("years")
            values.append({
                "name": indicator,
                "value": cb.get(indicator),
                "unit": units[indicator],
                "source": origin,
                "series": source.get("series"),
                "period": period,
                "retrieved_at": source.get("retrieved_at", RETRIEVED) if source else None,
                "status": "known" if origin else "unknown",
            })
        values.append({
            "name": "regional_factors",
            # Record exactly the multipliers read by _esg_components.
            # The regional catalogue also contains unused configuration.
            "value": {key: rf[key] for key in ("env_mult", "soc_mult", "eco_mult")},
            "unit": None,
            "source": "SORA.Earth methodology",
            "series": None,
            "period": None,
            "retrieved_at": None,
            "status": "known",
        })
        values.append({
            "name": "duration_factor", "value": duration_factor,
            "unit": "multiplier", "source": "SORA.Earth methodology",
            "series": None, "period": None, "retrieved_at": None,
            "status": "known",
        })
        calculation_context_out.append({
            "methodology_id": "sora-esg-project-v1",
            "calculation_kind": "project_formula_with_experimental_model",
            "weights": {"environment": 0.4, "social": 0.3, "economic": 0.3},
            "calculation_values": values,
            "benchmark_country": country_key if has_country else "Global Average",
        })

    score_env, score_soc, score_eco = _esg_components(
        project.budget, project.co2_reduction, project.social_impact, cb, rf
    )

    total = round((score_env * 0.4 + score_soc * 0.3 + score_eco * 0.3) * duration_factor * 100, 2)
    return min(total, 100.0), (score_env, score_soc, score_eco), cb, rf


def calculate_esg_score(project, region_name: str = "Europe") -> float:
    """Return the formula score without computing probabilities or recommendations."""
    total, _, _, _ = _project_scores(project, region_name)
    return total


def _project_probability_pct(model, features) -> float:
    try:
        return round(binary_probability(model, features) * 100, 2)
    except ValueError:
        raise HTTPException(503, "Model probability unavailable", headers={"Cache-Control": "private, no-store"}) from None


def calculate_esg(project, region_name: str = "Europe", provenance_out=None,
                  calculation_context_out=None, *, model_snapshot: Champion | None = None):
    """ESG score and the champion's success probability.

    `provenance_out`, when a list, receives the identity of the model that
    computed `success_probability`, taken together with the model itself before
    the prediction -- not re-read afterwards, when a reload may have replaced it.
    Scenario comparisons can pass one model_snapshot for all their probabilities.
    """
    from app.services.evaluation_provenance import format_project_number, project_duration_factor

    total, (score_env, score_soc, score_eco), cb, rf = _project_scores(
        project, region_name, calculation_context_out
    )
    if model_snapshot is None:
        model, current = rf_model, champion
    else:
        model, current = model_snapshot.model, model_snapshot
    # Use the captured model's own scaler when its provenance is known.
    feature_scaler = current.scaler if current is not None and current.model is model else None
    features_scaled = make_features(project, feature_scaler=feature_scaler)
    success_prob = _project_probability_pct(model, features_scaled)
    if provenance_out is not None:
        provenance_out.append(model_identity(model, current))

    category = getattr(project, "category", "Solar Energy")
    region   = getattr(project, "region",   "Europe")
    if ensemble_model_v2 is not None:
        feats_v2 = make_features_v2(project, category, region)
        success_prob_v2 = _project_probability_pct(ensemble_model_v2, feats_v2)
    else:
        success_prob_v2 = success_prob

    recommendations = []

    # CO2 advice: find smallest integer t/yr in (current, 500] that reaches >= 0.7, or declare unreachable
    if score_env < 0.7:
        target_co2 = None
        for t in range(int(project.co2_reduction) + 1, 501):
            s_env, _, _ = _esg_components(project.budget, t, project.social_impact, cb, rf)
            if s_env >= 0.7:
                target_co2 = t
                break
        if target_co2 is not None:
            recommendations.append(f"Increase CO2 reduction from {format_project_number(project.co2_reduction)} to {target_co2}+ t/yr to reach a Strong environmental rating")
        else:
            s_env_max, _, _ = _esg_components(project.budget, 500, project.social_impact, cb, rf)
            country_name = getattr(project, "region", None) or "this country"
            recommendations.append(f"A Strong environmental rating (70) is out of reach in {country_name} through CO2 reduction: at 500+ t/yr the score is {s_env_max * 100:.1f}; the rest is set by the country's renewable share and emissions per capita")

    # Social advice: find smallest integer in (current, 10] that reaches >= 0.7, or declare unreachable
    if score_soc < 0.7:
        target_si = None
        for t in range(int(project.social_impact) + 1, 11):
            _, s_soc, _ = _esg_components(project.budget, project.co2_reduction, t, cb, rf)
            if s_soc >= 0.7:
                target_si = t
                break
        if target_si is not None:
            recommendations.append(f"Raise social impact from {format_project_number(project.social_impact)} to {target_si}+ to reach a Strong social rating (community engagement, job creation programs)")
        else:
            _, s_soc_max, _ = _esg_components(project.budget, project.co2_reduction, 10, cb, rf)
            country_name = getattr(project, "region", None) or "this country"
            recommendations.append(f"A Strong social rating (70) is out of reach in {country_name}: at the maximum social impact of 10 the score is {s_soc_max * 100:.1f}, limited by the country's HDI")

    # Show the formula threshold without recommending extra spending.
    if score_eco < 0.7:
        target_budget = None
        # Start from current budget rounded up to next $1,000
        start_budget = (int(project.budget / 1000) + 1) * 1000

        # Check if reachable at max first
        _, _, s_eco_max = _esg_components(1e12, project.co2_reduction, project.social_impact, cb, rf)
        if s_eco_max >= 0.7:
            # Binary search for the threshold budget
            low = start_budget
            high = int(1e12)
            while low < high:
                mid = ((low + high) // 2000) * 1000  # Round to nearest $1,000
                _, _, s_eco = _esg_components(mid, project.co2_reduction, project.social_impact, cb, rf)
                if s_eco >= 0.7:
                    high = mid
                else:
                    low = mid + 1000
            target_budget = low
            # Verify the target
            _, _, s_eco_verify = _esg_components(target_budget, project.co2_reduction, project.social_impact, cb, rf)
            if s_eco_verify >= 0.7:
                recommendations.append(
                    f"Budget ${format_project_number(project.budget)}. On a $1,000 grid, "
                    f"${target_budget:,.0f} is the first budget scoring at least 70/100 on the economic component. "
                    "This measures spending scale. Assess cost per unit of benefit separately."
                )
            else:
                # Should not happen, but fall back to unreachable
                country_name = getattr(project, "region", None) or "this country"
                recommendations.append(f"A Strong economic rating (70) is out of reach in {country_name}: at any budget the score is capped at {s_eco_max * 100:.1f}, set by the country's GDP per capita")
        else:
            # Unreachable even at max budget
            country_name = getattr(project, "region", None) or "this country"
            recommendations.append(f"A Strong economic rating (70) is out of reach in {country_name}: at any budget the score is capped at {s_eco_max * 100:.1f}, set by the country's GDP per capita")

    # Scores below 50 trigger extra advice. The High risk threshold is 40.
    risk_level = "Low" if total >= 75 and success_prob >= 70 else ("Medium" if total >= 40 else "High")
    if project.co2_reduction >= 500:
        recommendations.append(
            "The formula caps the CO2 input at 500 t/yr. "
            "Compare the actual tonnes saved separately."
        )
    if project.duration_months > 36:
        recommendations.append(
            f"At {project.duration_months} months the formula reduces the weighted score by "
            f"{1 - project_duration_factor(project.duration_months):.0%}. Check the timeline against the project plan."
        )
    elif project.duration_months < 6:
        recommendations.append("Very short timeline may limit impact. Consider extending to 6-12 months")
    if total < 50:
        recommendations.append(f"{risk_level} risk. Prioritize improvements to CO2 reduction and social impact.")
    elif risk_level == "Low":
        recommendations.append("[OK] Strong ESG profile: a candidate for assessment against green bond standards")
    if not recommendations:
        recommendations.append("Strong project across all ESG dimensions — consider scaling up")

    result = {
        "total_score": total,
        "environment_score": round(score_env * 100, 1),
        "social_score": round(score_soc * 100, 1),
        "economic_score": round(score_eco * 100, 1),
        "success_probability": success_prob,
        "success_probability_v2": success_prob_v2,
        "recommendations": recommendations,
        "risk_level": risk_level,
        "esg_weights": {"environment": 0.4, "social": 0.3, "economic": 0.3},
    }
    return result


def _sanitize_pdf(text):
    return str(text).encode("ascii", "ignore").decode("ascii").strip()


# ===== ROUTERS =====
from fastapi import APIRouter as _APIRouter

from app.api import data_pipeline as data_api
from app.api import retrain as retrain_api
from app.api import drift as drift_api
from app.api import compare as compare_api
from app.api import ab_test as ab_api
from app.api import admin_snapshot
from app.api import admin_timeline
from app.api import admin_diagnostics
from app.api import project_access_log
from app.api import admin_ai_control
from app.api import ai_teammate_routes
from app.api import copilot_api
from app.api.embed import api as embed_api
from app.api.drift_baseline import router as drift_baseline_router
from app.api.explainability import router as explainability_router

_all_routers = [
    evaluate_api.router, predict_api.router,
    analytics_api.router, system_api.router, infra_api.router,
    data_api.router, retrain_api.router, drift_api.router,
    compare_api.router, ab_api.router, explain_api.router,
    calibration_api.router, ab_comparison_api.router, scheduler_routes.router, drift_monitor.router,
    compliance_api.router,
    map_api.router,
    reports_api.router,
]

# Include all routers with /api/v1 prefix + backward-compatible original paths
from fastapi import APIRouter
api_v1 = APIRouter(prefix="/api/v1")
for _r in _all_routers:
    api_v1.include_router(_r)
from app.auth_routes import router as auth_router
api_v1.include_router(embed_api.router)
api_v1.include_router(auth_router)
api_v1.include_router(admin_retrain_log.router)
api_v1.include_router(admin_snapshot.router)
api_v1.include_router(admin_timeline.router)
api_v1.include_router(admin_diagnostics.router)
api_v1.include_router(project_access_log.router)
api_v1.include_router(admin_ai_control.router)
api_v1.include_router(drift_baseline_router)
api_v1.include_router(explainability_router)
api_v1.include_router(copilot_api.router)
app.include_router(api_v1)
app.include_router(webhooks_api.router)
app.include_router(status_page_api.router)

# Backward compatibility: original paths (no prefix)
# DISABLED to avoid duplicate route registration / duplicate OpenAPI operation IDs
# for _r in _all_routers:
#     app.include_router(_r)
# app.include_router(auth_router)
app.include_router(ai_teammate_routes.router, prefix="/api/v1")
app.include_router(ml_v2_router)
app.include_router(map_russia.router)
app.include_router(predict_v2_api.router)
app.include_router(rag_api.router)
from app.api import forecast as forecast_api
app.include_router(forecast_api.router, prefix="/api/v1")
app.include_router(sentinel_api.router)


# --- MLOps domain metrics (Prometheus) ---
from prometheus_client import Counter, Histogram, Gauge

from app import prom_metrics  # noqa

# Instrumented here, exposed by `app/metrics_endpoint.py` (#262).
#
# `Instrumentator().expose(app)` used to serve `/metrics`, and it does handle
# multiprocess mode. What it cannot do is the other half: the staleness gauge
# below is meant to be computed by whoever collects, and `set_function` is
# silently not collected once the metrics live in memory-mapped files --
# accepted without error and simply absent, measured. So the route is ours and
# it recomputes that gauge immediately before reading the registry.
#
# The gauge itself dates from #188: refreshed from the handler of
# /api/v1/metrics/prometheus while infra/prometheus.yml scrapes /metrics at the
# root, it was published, scraped, and read 0.0 four hours after a successful
# retrain. It reached Grafana and meant nothing.
Instrumentator().instrument(app)

from app.metrics_endpoint import router as _metrics_router  # noqa: E402

app.include_router(_metrics_router)


# ===== MINIMAL ENDPOINTS (root, health, model-info) =====
@app.get("/")
def read_root():
    # app/static/index.html is a symlink to spa/index.html, which is build
    # output. Whenever the SPA has not been built the link dangles, and
    # FileResponse raises RuntimeError at request time rather than returning a
    # status -- a 500 where 404 is the honest answer. os.path.exists() resolves
    # the link, so a missing file and a dangling symlink are covered alike.
    index = os.path.join(BASE_DIR, "static", "index.html")
    if not os.path.exists(index):
        raise HTTPException(status_code=404, detail="UI is not built")
    return FileResponse(index)
@app.get("/dev")
async def dev_page():
    basedir = os.path.dirname(os.path.abspath(__file__))
    return FileResponse(os.path.join(basedir, "static", "dev.html"))



def _models_loaded() -> bool:
    """Whether the champion set that serves predictions is actually loaded.

    The RandomForest and XGBoost models. Read at call time, so this reflects the
    process's real state rather than a literal. `models_loaded: True` used to be
    hard-coded here and could not fail (#324): a worker that loaded nothing
    reported the same as one that loaded everything.
    """
    return bool(rf_model is not None and xgb_model is not None)


def _pdf_report_status() -> str:
    """Whether the PDF-report capability's dependency is importable."""
    import importlib.util
    return "ok" if importlib.util.find_spec("fpdf") is not None else "unavailable"


def _metrics_status() -> str:
    """Whether the Prometheus registry the metrics endpoints serve is importable."""
    import importlib.util
    return "ok" if importlib.util.find_spec("prometheus_client") is not None else "unavailable"


@app.get("/health")
def health():
    # A liveness probe: 200 means the process answered. `models_loaded` is the
    # real state now, not a hard-coded True (#324) -- readiness is /api/v1/ready.
    return {"status": "ok", "models_loaded": _models_loaded(), "version": "2.0.0"}


@app.get("/system/health", tags=["monitoring"])
def system_health():
    components = {
        "api": "ok",
        # The neural network is optional (#320): it used to count here, and an
        # unloaded one counted as present. "warn" is acceptable, not degraded.
        "ml_models": "ok" if _models_loaded() else "warn",
        "pdf_report": _pdf_report_status(),
        "metrics": _metrics_status(),
    }
    # Derived from the components, so it can actually change: "ok", "warn", or
    # "degraded" once any component is worse than a warning. It used to be a
    # literal "ok" (#324).
    if any(v not in ("ok", "warn") for v in components.values()):
        status = "degraded"
    elif any(v == "warn" for v in components.values()):
        status = "warn"
    else:
        status = "ok"
    return {
        "status": status,
        "app_version": "2.0.0",
        "python_version": platform.python_version(),
        "server_time_utc": datetime.utcnow().isoformat() + "Z",
        "components": components,
    }


@app.get("/model-info")
def model_info():
    return model_meta


@app.get("/model-metrics")
def get_model_metrics():
    return model_metrics

# --- Startup/shutdown lifecycle ---
from concurrent.futures import ProcessPoolExecutor
import asyncio

_executor: ProcessPoolExecutor = None

@app.on_event("startup")
async def startup_event():
    # A malformed webhook allowlist should surface here, where the deployment
    # can see it, rather than when a drift event first reaches the dispatcher.
    # At startup rather than at import, so alembic and the CLI tools -- which
    # import the same modules and never send a webhook -- are not broken by a
    # setting that does not concern them. An empty allowlist is not malformed:
    # it warns and leaves webhooks fail-closed.
    from app.services.outbound import validate_configuration
    validate_configuration()

    import asyncio

    # First, and synchronously: if the schema is not there, nothing below is
    # worth starting. Here rather than at import time, so that importing the
    # application -- for alembic, a CLI, or test collection -- does not require a
    # reachable database.
    assert_schema_ready()

    # A misconfigured frame policy stops the boot rather than the page.
    #
    # Discovering it on the first embed request would leave the deployment
    # looking healthy -- every other route working, health green -- while the
    # one control that module exists to provide was unusable. Unset is fine and
    # means the documented open default; set-and-malformed is refused, because
    # nobody sets it except to restrict.
    from app.api.embed.api import validate_frame_ancestors_config
    validate_frame_ancestors_config()

    async def _bg_refresh():
        try:
            from app.external_data import refresh_all_countries
            await asyncio.to_thread(refresh_all_countries)
        except Exception:
            pass
    asyncio.create_task(_bg_refresh())

    # Pre-train forecast models in background
    # Note: Redis lock in scheduled_pretrain_forecast_models prevents duplicate work
    # Multiple workers will try, but only first succeeds - others skip silently
    async def _pretrain_forecast():
        """Pre-train all forecast models to eliminate cold-start delay."""
        try:
            from app.scheduler import scheduled_pretrain_forecast_models
            result = await asyncio.to_thread(scheduled_pretrain_forecast_models)
            if result.get("status") != "skipped":
                logger.info("Forecast pre-training complete")
        except Exception as e:
            logger.warning(f"Forecast pre-training failed: {e}", exc_info=True)
    asyncio.create_task(_pretrain_forecast())

    global _executor
    _executor = ProcessPoolExecutor(max_workers=4)
    app.state.executor = _executor
    from app.scheduler import init_scheduler
    init_scheduler()

@app.on_event("shutdown")
async def shutdown_event():
    from app.scheduler import shutdown_scheduler
    shutdown_scheduler()
    app.state.executor.shutdown(wait=True)

from fastapi.responses import FileResponse
import os

@app.get("/admin", tags=["admin"])
def admin_dashboard():
    basedir = os.path.dirname(os.path.abspath(__file__))
    return FileResponse(os.path.join(basedir, "static", "admin-dashboard.html"))

# --- UI ROUTES ---
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles
from pathlib import Path as _Path

_STATIC = _Path(__file__).parent / "static"
app.mount("/static", StaticFiles(directory=_STATIC), name="static")

# No route for "/" here. read_root() above already registers it, and FastAPI
# matches in registration order, so a second "/" is unreachable -- this one served
# pages/landing.html and never ran. The React SPA is what "/" is meant to answer
# with now; the legacy pages below are still reachable at their own paths.
#
# Whether the legacy UI should survive at all is a separate question and is not
# decided here.
@app.get("/auth/login", response_class=HTMLResponse, include_in_schema=False)
async def _login_page():
    return FileResponse(_STATIC / "pages/login.html")

@app.get("/app/{path:path}", response_class=HTMLResponse, include_in_schema=False)
async def _app_shell(path: str = ""):
    return FileResponse(_STATIC / "pages/app.html")

@app.get("/admin/{path:path}", response_class=HTMLResponse, include_in_schema=False)
async def _admin_shell(path: str = ""):
    return FileResponse(_STATIC / "pages/admin.html")
# --- /UI ROUTES ---

from fastapi.responses import RedirectResponse as _RR
@app.get("/favicon.ico", include_in_schema=False)
def _favicon():
    """Browsers request this by default on every visit, regardless of what a
    page's <link rel="icon"> declares. No .ico was ever added -- the site
    uses favicon.svg only -- so this 500'd with FileNotFoundError on every
    real visit (confirmed live: reproducible, not bot traffic only) instead
    of the 404 a browser silently accepts for a missing favicon. Redirects
    to the SVG that already exists and already serves 200, rather than
    adding a legacy .ico file there was never a reason to maintain."""
    return _RR(url="/favicon.svg", status_code=302)

# ===== SORA_SPA_MOUNT =====
from app.spa_assets import SpaAssets
from fastapi.responses import FileResponse
from fastapi import HTTPException
from pathlib import Path as _P

# Override via SORA_SPA_DIR to check the route registry with the SPA present,
# as in the image. Production does not set this.
_SPA_DIR = _P(os.environ.get("SORA_SPA_DIR") or (_P(__file__).parent / "static"))
_SPA_INDEX = _SPA_DIR / "index.html"
_SPA_ASSETS = _SPA_DIR / "assets"

if _SPA_ASSETS.exists():
    app.mount("/assets", SpaAssets(directory=_SPA_ASSETS), name="spa_assets")

if _SPA_INDEX.exists():
    @app.get("/{spa_path:path}", include_in_schema=False)
    async def _sora_spa(spa_path: str):
        blocked = ("api/", "admin/", "health", "metrics",
                   "docs", "openapi.json", "redoc")
        # Security: block sensitive paths
        if spa_path.startswith(blocked) or spa_path.startswith(".") or "/.env" in spa_path or spa_path == ".env":
            raise HTTPException(status_code=404)
        candidate = _SPA_DIR / spa_path
        if candidate.is_file():
            return FileResponse(candidate)
        return FileResponse(_SPA_INDEX)
# ===== /SORA_SPA_MOUNT =====

# === SPA v2 mount ===
from fastapi.staticfiles import StaticFiles as _SPA_Static
from fastapi.responses import FileResponse as _SPA_File
from pathlib import Path as _SPA_Path
_SPA2 = _SPA_DIR / "spa"
if _SPA2.exists() and (_SPA2 / "assets").exists():
    app.mount("/v2/assets", _SPA_Static(directory=str(_SPA2 / "assets")), name="spa_assets")
    @app.get("/v2", include_in_schema=False)
    def _spa_v2_root():
        return _SPA_File(str(_SPA2 / "index.html"))
    @app.get("/v2/{full_path:path}", include_in_schema=False)
    def _spa_v2_any(full_path: str):
        return _SPA_File(str(_SPA2 / "index.html"))

# === SPA catch-all ===
from fastapi.responses import FileResponse as _CA_File
from pathlib import Path as _CA_Path
from fastapi import Request as _CA_Request
_CA_INDEX = _CA_Path(__file__).parent / "static" / "spa" / "index.html"
_CA_RESERVED = ("api", "static", "health", "metrics", "docs", "redoc", "openapi.json", "ws", "v2", "favicon.svg", "favicon.ico")

@app.get("/{full_path:path}", include_in_schema=False)
def _spa_catchall(full_path: str):
    from fastapi import HTTPException
    top = full_path.split("/", 1)[0]
    # Security: block reserved paths and sensitive files
    if top in _CA_RESERVED:
        raise HTTPException(status_code=404)
    if full_path.startswith(".") or "/.env" in full_path or full_path == ".env" or ".git" in full_path:
        raise HTTPException(status_code=404)
    if _CA_INDEX.exists():
        return _CA_File(str(_CA_INDEX))
    raise HTTPException(status_code=404)


#: A route that matches every path: `/{anything:path}` and nothing else.
#:
#: Matched by shape rather than by name, and that is the whole point. This
#: skipped `"/{full_path:path}"` as a literal string, so it saw the SPA
#: catch-all and itself and missed a third registered a few lines above under
#: `if _SPA_INDEX.exists()` -- spelled `/{spa_path:path}`.
#:
#: That route exists only where the SPA has been built. It is absent in CI and
#: present in the image, so every absent path answered 404 in the test suite
#: and 405 on production. Measured 2026-08-14: `POST /api/v1/definitely-not-here`
#: returned 405 from the container while the suite was green.
#:
#: Anchored, so a real route like `/app/{path:path}` is not skipped -- it
#: matches only under its prefix and a match there is a genuine one.
_GLOBAL_CATCHALL = re.compile(r"^/\{[A-Za-z_][A-Za-z0-9_]*:path\}$")


def _is_global_catchall(path) -> bool:
    return bool(path) and bool(_GLOBAL_CATCHALL.match(path))


@app.api_route(
    "/{full_path:path}",
    methods=["POST", "PUT", "PATCH", "DELETE"],
    include_in_schema=False,
)
def _catchall_absent_is_not_wrong_method(full_path: str, request: _CA_Request):
    """A path with no route is 404; a path with other verbs is still 405.

    The SPA catch-all above is registered for GET only. Starlette matches a
    route by path first, so an unmatched POST anywhere in the API found that
    route, failed the method check, and got **405 Method Not Allowed** --
    across the whole surface:

        POST /api/v1/ab/compare          405     (no such route)
        POST /api/v1/totally/made/up     405     (no such route)
        GET  /api/v1/totally/made/up     404

    405 says the resource exists and the verb is wrong. That is a different
    claim from "no such thing", and it sent an investigation the wrong way:
    issue #4 records `/api/v1/ab/compare` as "endpoint exists but doesn't
    accept POST -- need to add POST handler". There is no such endpoint. The
    router under /api/v1/ab has exactly predict, split and stats.

    Answering 404 unconditionally would be the same defect mirrored -- POST to
    the real GET-only `/api/v1/ab/stats` would then deny the path exists. So
    the routing table is asked: if some other route matches this path with a
    different method, the original 405 is the honest answer and is preserved.

    Registered after every include_router, so a real route for this method
    still wins on order.
    """
    from starlette.routing import Match

    scope = dict(request.scope)
    for route in app.routes:
        if _is_global_catchall(getattr(route, "path", None)):
            continue  # every catch-all, including this one
        try:
            match, _ = route.matches(scope)
        except Exception:
            continue
        if match is not Match.NONE:
            # Path is real, this verb is not. That is what 405 is for.
            raise HTTPException(status_code=405, detail="Method Not Allowed")

    raise HTTPException(status_code=404, detail="Not Found")
