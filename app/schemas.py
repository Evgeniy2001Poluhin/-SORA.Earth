from datetime import datetime
from unicodedata import category as unicode_category

from pydantic import AliasChoices, BaseModel, ConfigDict, Field, field_validator
from typing import Annotated, Optional, List, Tuple, Dict, Any, Literal, Union

PROJECT_BUDGET_MAX = 100_000_000_000
PROJECT_CO2_MAX = 10_000
PROJECT_DURATION_MAX = 120


class ProjectInput(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    name: str = Field(default="Project", validation_alias=AliasChoices("name", "project_name"))
    budget: float = Field(
        default=50000,
        ge=1000,
        le=PROJECT_BUDGET_MAX,
        alias="budget_usd",
        description="Budget in USD (range: $1K to $100B based on training data)"
    )
    co2_reduction: float = Field(
        default=50,
        ge=0,
        le=PROJECT_CO2_MAX,
        alias="co2_reduction_tons_per_year",
        description="CO2 reduction tons/year (max 10K tons based on training data)"
    )
    social_impact: float = Field(
        default=5,
        ge=0,
        le=10,
        alias="social_impact_score",
        description="Social impact score 0-10 (interface range 1-10)"
    )
    duration_months: int = Field(
        default=12,
        ge=1,
        le=PROJECT_DURATION_MAX,
        alias="project_duration_months",
        description="Duration in months (1-120 range from training data)"
    )
    category: Optional[str] = "Solar Energy"
    region: Optional[str] = Field(default="Europe", alias="country")
    lat: Optional[float] = 50.0
    lon: Optional[float] = 10.0

    @field_validator("budget")
    @classmethod
    def validate_budget_range(cls, v: float) -> float:
        """Validate budget is within training data range to prevent extrapolation."""
        if v < 1000:
            raise ValueError(f"budget ${v:,.0f} below training range (min $1,000)")
        if v > PROJECT_BUDGET_MAX:
            raise ValueError(f"budget ${v:,.0f} exceeds training range (max $100B)")
        return v

    @field_validator("co2_reduction")
    @classmethod
    def validate_co2_range(cls, v: float) -> float:
        """Validate CO2 is within training data range."""
        if v < 0:
            raise ValueError("co2_reduction cannot be negative")
        if v > PROJECT_CO2_MAX:
            raise ValueError(f"co2_reduction {v:,.1f} tons exceeds training range (max 10K tons/year)")
        return v

    @field_validator("region")
    @classmethod
    def validate_country(cls, v: Optional[str]) -> Optional[str]:
        """
        Validate that country is supported.

        The default "Europe" stands for "no country given": accepting it preserves
        the existing behavior for requests that omit the country, and avoids breaking
        every internal path that rebuilds ProjectInput from model_dump() (what_if,
        Monte Carlo, compare). What an omitted country should mean is an open owner
        question (finding 30.7). Unknown countries (Kenya, USA, Atlantis, "") are refused.
        """
        if v is None:
            return v

        # Accept the field's own default to preserve "no country given" semantics
        default_value = cls.model_fields["region"].default
        if v == default_value:
            return v

        from app.countries import check_country
        return check_country(v)

class GHGInput(BaseModel):
    electricity_kwh: float = Field(default=10000, ge=0)
    natural_gas_m3: float = Field(default=500, ge=0)
    diesel_liters: float = Field(default=200, ge=0)
    petrol_liters: float = Field(default=300, ge=0)
    flights_km: float = Field(default=5000, ge=0)
    waste_kg: float = Field(default=1000, ge=0)

class ESGResult(BaseModel):
    total_score: float
    environment_score: float
    social_score: float
    economic_score: float
    #: NB: this class is wired to no route -- `POST /api/v1/evaluate` declares
    #: no `response_model`, so nothing here reaches the OpenAPI page and the
    #: endpoint an ESG user reaches for first publishes no schema at all. The
    #: description is written anyway, so that whoever wires it does not have to
    #: rediscover #232 first. `tests/test_the_api_says_what_success_probability_is.py`
    #: records the gap by asserting the route's own 200 schema is `{}` -- so it
    #: goes red the day a response_model is declared, whichever model that is.
    #: It first asserted that *this class* was unpublished, which the realistic
    #: fix would have left true.
    success_probability: float = Field(
        ..., description=(
            "Model estimate of a **heuristic** label, not a validated outcome. `success` is derived from a project's administrative status and closing date, and `duration_months` is a second reading of the same fact -- so most of the model's apparent skill is that leak. Measured 2026-09-20: ROC AUC 0.9165 with every feature, 0.8700 from budget and duration alone, 0.6605 with the closing-date-derived column removed. Use it to rank and to explain, not as evidence a project will succeed (#232, resolved as 'retire the quality claim')."
        )
    )
    recommendations: list
    risk_level: str
    esg_weights: dict
    region: Optional[str] = None
    lat: Optional[float] = None
    lon: Optional[float] = None


# ─── Forecasting Schemas ───────────────────────────────────────────────────

class ForecastPoint(BaseModel):
    ds: str = Field(..., description="Date in YYYY-MM-DD format")
    yhat: float = Field(..., description="Point prediction")
    yhat_lower: float = Field(..., description=(
        "Lower bound of the model's prediction interval. Nominally 90% for most models; "
        "the linear model uses +/-1.96 sigma (nominally 95%). Model-based, not a measured coverage."))
    yhat_upper: float = Field(..., description=(
        "Upper bound of the model's prediction interval. Nominally 90% for most models; "
        "the linear model uses +/-1.96 sigma (nominally 95%). Model-based, not a measured coverage."))


class HistoryPoint(BaseModel):
    ds: str
    y: float
    is_observed: Optional[bool] = Field(None, description="True for a recorded daily mean, false for interpolation, null if unknown.")


class ForecastResponse(BaseModel):
    history: List[HistoryPoint]
    forecast: List[ForecastPoint]
    model: str
    metric: str
    confidence: Optional[Literal["high", "medium", "low"]] = None
    metadata: Optional[Dict[str, Any]] = None


class ForecastCacheStats(BaseModel):
    cache_size: int
    invalidated: Optional[int] = None

# --- ingestion attention (#74) ----------------------------------------------


class IngestionAttentionRow(BaseModel):
    """One source, and the verdict on its latest finished run.

    Every input the action was derived from travels with it. A row holding
    `escalate` and a vintage of 590 days cannot be re-read a month later
    without the tolerance that was in force -- a threshold can move, and then
    nobody can tell whether the data was old or the number changed.
    """

    source: str
    required_action: Optional[str] = None
    reason_code: Optional[str] = None
    status: Optional[str] = None
    source_vintage_seconds: Optional[float] = None
    max_vintage_seconds: Optional[float] = None
    freshness_status: Optional[str] = None
    records_received: Optional[int] = None
    records_accepted: Optional[int] = None
    records_rejected: Optional[int] = None
    failure_reason: Optional[str] = None
    finished_at: Optional[str] = None


class IngestionAttention(BaseModel):
    """Sources ordered by what they need, not by when they last ran.

    `needs_attention` counts everything that is not `none`, including rows whose
    action is NULL: a record that cannot be read is not one to skip past.
    """

    count: int
    needs_attention: int
    sources: List[IngestionAttentionRow]


class CoverageGap(BaseModel):
    """One day a point did not supply enough observations to be usable.

    The M3 declaration binds the target to a daily mean computed only when at
    least 80% of the expected hourly observations are present. A day below that
    is absent, and an absent day is one fewer window the §7 gate can use --
    which moves the earliest evidential date.

    Nothing watched this. `/ingestion/attention` reports the verdict of each
    source's latest *run*: it sees "the ingester stopped", and only weakly,
    since openmeteo declares no `max_vintage_hours`. A day where 18 of 24
    hourly observations arrived leaves every run successful and every freshness
    check content.
    """

    day: str
    region_id: str
    indicator: str
    observations: int
    required: int


class ObservationCoverage(BaseModel):
    """Point-days that fall short, and what was asked to find them.

    The grid is every UTC day in the window crossed with every declared point
    due that day, so `gap_count` and `complete_days` both count point-days and
    together make up the expected number. A point with no rows on a day is a
    gap. `days_examined` counts calendar days and `points_examined` counts the
    declared points due in the window.

    The denominators sit beside `gaps` on purpose. A response holding an empty
    list means either "nothing fell short" or "nothing was looked at", and those
    are different facts about a deployment -- the denominator tells them apart.
    """

    source: str
    indicator: str
    required_per_day: int
    days_examined: int
    points_examined: int
    complete_days: int
    gap_count: int
    gaps: List[CoverageGap]


class ObservationRow(BaseModel):
    """One environmental observation, with its provenance in typed fields.

    #84. The table was written by three ingesters and read by no API at all, so
    the one thing the air-quality work was careful to record -- that a CAMS
    reanalysis is a model's estimate and not an instrument's reading -- had
    nobody to tell.

    `measurement_kind` and `model` are not columns and are not parsed out of
    `metadata_json` per row. They come from `app/ingesters/source_register.py`,
    which states them once per source: a per-row copy can disagree with the
    declaration, and then two answers to one question exist with nothing to
    choose between them.

    `metadata_json` itself is never handed to the caller. It is free-form text
    that happens to hold JSON today, and publishing it would make every key any
    ingester ever wrote part of this contract.
    """

    id: int
    region_id: str
    country_code: Optional[str] = None
    latitude: Optional[float] = None
    longitude: Optional[float] = None

    indicator: str
    value: Optional[float] = None
    unit: Optional[str] = None

    source: str
    #: measured | modelled | administrative_snapshot | administrative_fetched | static_baseline
    measurement_kind: str
    #: The named model behind a `modelled` value; None for every other kind.
    model: Optional[str] = None

    #: When the thing happened. NULL where the source has no observation time,
    #: which is a fact about the source and not a gap to fill (#121).
    event_time: Optional[str] = None
    #: When this system read it. Never a substitute for the above: writing the
    #: fetch time into `event_time` is what stamped 12,240 rows as observed on
    #: the day they were ingested.
    ingested_at: Optional[str] = None
    #: observed | period | not_applicable | legacy_ingestion_time
    temporal_kind: Optional[str] = None
    period_start: Optional[str] = None
    period_end: Optional[str] = None

    is_valid: bool


class ObservationPage(BaseModel):
    """A page of observations, and what was asked for to get it.

    The filters travel back with the rows. A page of 50 modelled readings looks
    identical to a page of 50 measured ones, and a caller that lost track of
    which it requested cannot recover it from the rows alone -- every row would
    agree with either belief.
    """

    count: int
    limit: int
    offset: int
    #: True when more rows match the filter than this page carries.
    has_more: bool
    #: Echoed exactly as applied, including the defaults the caller did not set.
    filters: dict
    observations: List[ObservationRow]


# --- GET /api/v1/model/drift ------------------------------------------------
#
# The first migrated contract (#239). The endpoint used to answer 200 with four
# incompatible bodies: the verdict was called `drift` on two branches,
# `drift_detected` on a third, and was absent on the fourth. A consumer written
# against the successful branch -- the only one visible in development -- read
# `undefined` everywhere else, and `undefined` reads as "no drift".
#
# Three rules hold the shape together:
#
#   * every 200 carries the same field set, so no consumer ever reads a missing
#     key;
#   * `drift_detected` is a boolean only when a verdict was actually computed,
#     and `null` otherwise -- never `false`, which is a claim nobody made;
#   * a broken deployment is not a data state. Missing SciPy is a 503, because
#     scipy==1.13.1 is a declared dependency and its absence is a fault, not an
#     answer about drift.


class KsFeatureStat(BaseModel):
    """One feature's two-sample KS result."""

    ks_stat: float
    p_value: float
    drift: bool


class _ModelDriftBase(BaseModel):
    """Fields every answer carries, whatever its status."""

    window: int = Field(..., description="Size of the recent window requested.")
    observations: int = Field(
        ..., description="Rows actually available in that window; 0 when there is no log."
    )
    features: Dict[str, KsFeatureStat] = Field(
        default_factory=dict,
        description=(
            "Per-feature KS results. Empty means 'no feature produced a result' "
            "ONLY when status is 'ok'; on every other status nothing was measured."
        ),
    )
    reason_code: Optional[str] = Field(
        None, description="Machine-readable detail for a non-'ok' status."
    )


class ModelDriftMeasured(_ModelDriftBase):
    """A verdict was computed."""

    status: Literal["ok"]
    drift_detected: bool


class ModelDriftNotMeasured(_ModelDriftBase):
    """A legitimate domain state: there was not enough to compute a verdict.

    Still 200, because "no data yet" is an answer about the world rather than a
    failure. `drift_detected` is null and not false: false would assert that
    drift was looked for and not found.
    """

    status: Literal["no_log", "insufficient_data"]
    drift_detected: None = None


class ModelDriftUnavailable(_ModelDriftBase):
    """The service could not run the test at all. Served with 503, never 200."""

    status: Literal["unavailable"]
    drift_detected: None = None


ModelDriftResponse = Annotated[
    Union[ModelDriftMeasured, ModelDriftNotMeasured],
    Field(discriminator="status"),
]


# --- POST /api/v1/ab/predict and /api/v1/ab/split ---------------------------
#
# Migration under docs/API_CONTRACT_ROADMAP.md §4. Two routes, one file, the
# same shape as /predict/v2 -- and one of them is worse, because it is a write.
#
#   /ab/predict  any exception answered 200 with {"error": str(e)}. No
#                probability, so a consumer reading it finds nothing where a
#                number belongs; and the exception text went to the caller,
#                which #247 already removed from the MLflow path
#   /ab/split    an out-of-range percentage answered 200 with
#                {"error": "must be 0.0-1.0"} and did not change the split.
#                A caller that sets 5.0 is told 200 and believes it took
#
# The split range is now a constraint on the parameter, so FastAPI refuses it
# before the handler runs. The branch is not fixed, it is gone: a validation
# rule written as an `if` inside a handler applies only where somebody
# remembered to write it, and does not appear in the schema at all.


class ABPredictOk(BaseModel):
    """One A/B prediction, from whichever arm the split selected."""

    model_config = ConfigDict(protected_namespaces=())

    model: str = Field(..., description="Which arm answered: model_a_rf or model_b_ensemble_v2.")
    probability: float = Field(..., ge=0.0, le=1.0)
    prediction: Literal["approved", "rejected"]
    latency_ms: float = Field(..., ge=0.0)
    traffic_split: Dict[str, float]


class ABPredictUnavailable(BaseModel):
    """A model could not answer. 503, and no probability field at all.

    `detail` is a fixed sentence, not the exception. The text of an unexpected
    error names internals -- module paths, column names, occasionally values --
    and the caller can do nothing with it. It goes to the log instead.
    """

    reason_code: Literal["model_unavailable"]
    detail: str


class ABSplitOk(BaseModel):
    """The split after a successful change."""

    status: Literal["ok"]
    traffic_split: Dict[str, float]


# --- POST /api/v1/predict/v2 ------------------------------------------------
#
# Migration under docs/API_CONTRACT_ROADMAP.md §4. Same trade as #247: a fault
# stops being a 200.
#
# The registry being unreachable answered 200 with `success_probability: null`,
# no `predicted_class` at all, and `fallback_to_v1: true`. Three problems in
# one body:
#
#   a null probability rendered as 0 reads as "this project will fail" -- a
#   prediction, not an outage
#   `predicted_class` was absent, so `body.get("predicted_class")` is None,
#   which a naive consumer coerces to 0: the same wrong verdict by another route
#   `fallback_to_v1` claimed an action. Nothing here falls back, and the flag
#   was read nowhere in this repository -- measured: one write, zero reads
#
# The flag is removed rather than documented. A field naming a behaviour nobody
# performs is worse than no field: it tells the reader the system did something
# it did not.


class PredictV2Ok(BaseModel):
    """A prediction from the registry champion."""

    model_config = ConfigDict(protected_namespaces=())

    success_probability: float = Field(
        ..., ge=0.0, le=1.0, description=(
            "Model estimate of a **heuristic** label, not a validated outcome. `success` is derived from a project's administrative status and closing date, and `duration_months` is a second reading of the same fact -- so most of the model's apparent skill is that leak. Measured 2026-09-20: ROC AUC 0.9165 with every feature, 0.8700 from budget and duration alone, 0.6605 with the closing-date-derived column removed. Use it to rank and to explain, not as evidence a project will succeed (#232, resolved as 'retire the quality claim')."
        )
    )
    predicted_class: int = Field(
        ..., description="1 when the probability is at least 0.5, else 0."
    )
    model: Dict[str, Any] = Field(
        default_factory=dict, description="Which model answered, from the registry."
    )


class PredictV2Unavailable(BaseModel):
    """The registry could not answer. Served with 503, never 200.

    No probability field at all, rather than a null one: a caller reading the
    body of a 503 must not find a place where a number is supposed to be.
    """

    model_config = ConfigDict(protected_namespaces=())

    reason_code: Literal["registry_unavailable"]
    detail: str = Field(..., description="Human-readable, safe to show.")
    model: Dict[str, Any] = Field(
        default_factory=dict, description="What the registry reports about itself."
    )


class NeuralNetworkUnavailable(BaseModel):
    """The neural network has no loaded weights. Served with 503, never 200.

    Until #320 the route answered 200 from a randomly initialised network, and
    each worker held a different one. No probability field, for the reason
    PredictV2Unavailable gives: a 503 body must hold no place for a number.
    """

    reason_code: Literal["neural_network_unavailable"]
    detail: str = Field(..., description="Human-readable, safe to show.")


# --- POST /api/v1/mlops/auto-retrain ----------------------------------------
#
# Migration under docs/API_CONTRACT_ROADMAP.md §4, priority P0: a retrain
# verdict is acted on as a decision. The handler had two 200 shapes and no way
# for a caller to tell which it was holding -- `promoted`, `old_auc`, `new_auc`
# and `reject_reason` exist only when a retrain actually ran, and their absence
# was indistinguishable from a run that produced none.
#
# Discriminated on `retrained`, not on `status`, because `status` does not
# separate the cases: "we declined to decide" is `skipped` and "we decided not
# to retrain" is `ok`, and both carry the same body. What a caller has to
# branch on is whether a model was trained.

AnyModelDrift = Annotated[
    Union[ModelDriftMeasured, ModelDriftNotMeasured, ModelDriftUnavailable],
    Field(discriminator="status"),
]


class _AutoRetrainBase(BaseModel):
    """What every answer carries."""

    status: Literal["ok", "skipped"] = Field(
        ...,
        description=(
            "'skipped' means no verdict was reached -- the drift check could "
            "not run, or there was not enough to measure. 'ok' means the "
            "endpoint decided, which includes deciding not to retrain."
        ),
    )
    drift_detected: Optional[bool] = Field(
        ...,
        description=(
            "null when nothing was measured. Not false: false asserts that "
            "drift was looked for and not found."
        ),
    )
    drift_result: AnyModelDrift = Field(
        ..., description="The drift answer this decision was taken on."
    )
    reason: Optional[str] = Field(
        None, description="Machine-readable detail: why this branch was taken."
    )


class AutoRetrainNotRun(_AutoRetrainBase):
    """No model was trained. Three ways to arrive here, told apart by `reason`.

    `drift_check_unavailable` and `drift_not_measured` come with
    `status='skipped'`; `drift_not_detected` with `status='ok'`, because that
    one is a verdict.
    """

    retrained: Literal[False]
    drift_status: Optional[str] = Field(
        None,
        description="The drift status that led to skipping, when it was measured.",
    )


class AutoRetrainRan(_AutoRetrainBase):
    """A model was trained and the promotion gate answered.

    `promoted` is the gate's verdict, not "training succeeded". A rejected
    model is a normal outcome and still 200: the endpoint did what it was asked
    and the answer is that the candidate is not better.
    """

    retrained: Literal[True]
    forced: bool = Field(
        ..., description="True when the caller passed force=true, bypassing the verdict."
    )
    promoted: bool
    activated: bool = Field(
        False,
        description=(
            "True when a promoted candidate was activated into runtime/active "
            "and the worker answering this request reloaded it. The other "
            "backend workers keep the previous champion until they restart, so "
            "this is not a claim that the whole fleet is serving the new model."
        ),
    )
    activation_error: Optional[str] = Field(
        None,
        description=(
            "Set when a promoted candidate could not be activated. The gate's "
            "verdict stands and the previous champion keeps serving; what failed "
            "is moving the new model into place."
        ),
    )
    old_auc: Optional[float] = Field(None, description="AUC of the model that was serving.")
    new_auc: Optional[float] = Field(None, description="AUC of the candidate.")
    reject_reason: Optional[str] = Field(
        None, description="Which of the promotion gate's refusals fired. Null when promoted."
    )
    # Deliberately untyped: this is `_do_retrain`'s contract, not this
    # endpoint's, and tightening it here would declare a shape nobody has
    # verified. It is its own migration.
    retrain_result: Any = None
    finalisation_error: Optional[str] = Field(
        None,
        description=(
            "Set when the retrain_log row could not be updated. The training "
            "and the verdict still happened; what failed is the record of them."
        ),
    )


AutoRetrainResponse = Annotated[
    Union[AutoRetrainNotRun, AutoRetrainRan],
    Field(discriminator="retrained"),
]


class RegistryRetryResult(BaseModel):
    """The outcome of re-registering a run's already-trained model (#327).

    `outcome` is one of the codes in `app/registry_retry.py`: `registered`,
    `already_registered`, `staged_missing`, `still_writing`,
    `registration_failed`, `no_model_version`, `no_run_id`, `not_found`. It is a
    verdict, not an error -- every one is a 200, because the endpoint did what it
    was asked and this says what it found.
    """

    outcome: str
    retrain_log_id: int
    detail: str
    model_version: Optional[str] = Field(
        None, description="The run's recorded model version, when the row carries one."
    )
    run_id: Optional[str] = Field(
        None, description="The run whose staged candidate was addressed, when known."
    )


# --- GET /api/v1/model/drift/mlflow-history ---------------------------------
#
# Second migration under docs/API_CONTRACT_ROADMAP.md. Three bodies became two,
# and the one that mattered stopped being a 200.
#
# MLflow being unreachable used to answer 200 with
# `{"events": [], "count": 0, "error": "<exception text>"}`. On screen that is
# "Drift timeline (MLflow): 0 events" -- indistinguishable from a working MLflow
# with nothing recorded. One is a fault, the other is a fact, and the operator
# could not tell them apart. The exception text was also echoed to the caller.
#
# Unlike the KS report next door, an empty list here IS a measurement: MLflow
# answered and holds no drift events. So there are two statuses, not three.


class MlflowHistoryOk(BaseModel):
    """MLflow answered. `events` may be empty, and that is a real answer."""

    status: Literal["ok"]
    #: Rows as MLflow returned them. Deliberately not pinned field by field: the
    #: keys are MLflow column names selected at query time ("metrics.drift_score"
    #: and friends, which are not Python identifiers), and the set varies with
    #: what the tracking server actually stored. A stricter model would either
    #: drop columns or promise ones that are often absent.
    events: List[Dict[str, Any]] = Field(default_factory=list)
    count: int
    reason_code: Optional[str] = None


class MlflowHistoryUnavailable(BaseModel):
    """MLflow could not be queried. Served with 503, never 200."""

    status: Literal["unavailable"]
    events: List[Dict[str, Any]] = Field(default_factory=list)
    count: int = 0
    #: A fixed machine-readable string. The exception text is logged, not
    #: returned: it reached the caller before, and an error message from a
    #: tracking client is not something a browser should be shown.
    reason_code: str


MlflowHistoryResponse = MlflowHistoryOk


# --- POST /api/v1/evaluate/monte-carlo --------------------------------------
#
# Fourth migration under docs/API_CONTRACT_ROADMAP.md.
#
# "Every one of N simulations raised" used to answer 200 with
# `{"error": "no successful runs"}`. A caller reading `mean` got `undefined`,
# and `undefined` reads as zero on the way to a chart. It is not a state of the
# world -- it is the service failing to compute anything, with the reasons
# discarded by `except Exception: continue`.
#
# The second fix here is `n`. It counted *successful* runs while reading as the
# number requested: ask for 1000, have 950 raise, and the answer says `n: 50`
# with no way to tell that from a request for 50. `requested` is now stated
# beside it, so a distribution computed from a fraction of the sample says so.


class MonteCarloHistogram(BaseModel):
    edges: List[float]
    counts: List[int]


class MonteCarloOk(BaseModel):
    """A distribution was computed. `n` may still be below `requested`."""

    status: Literal["ok"]
    #: Simulations asked for, after clamping to the endpoint's own bounds.
    requested: int
    #: Simulations that produced a score. Kept under its original name: the
    #: only consumer reads `n`, and it has always meant "successful runs".
    n: int
    #: Simulations that raised. `requested == n + failed` always holds, so a
    #: caller can see a shortfall instead of inferring one.
    failed: int
    mean: float
    stdev: float
    min: float
    max: float
    p10: float
    p50: float
    p90: float
    histogram: MonteCarloHistogram
    reason_code: Optional[str] = None


class MonteCarloUnavailable(BaseModel):
    """Nothing could be computed. Served with 503, never 200.

    503 rather than 500 or 422: a computation service that produced no result
    at all is unavailable for the purpose asked of it. The request itself
    passed validation, and the endpoint clamps every field into range before
    simulating, so it cannot claim the input is at fault.
    """

    status: Literal["unavailable"]
    requested: int
    n: int = 0
    failed: int
    reason_code: str


# --- GET /api/v1/lstm-status ------------------------------------------------
#
# Fifth migration under docs/API_CONTRACT_ROADMAP.md.
#
# The failure branch answered 200 with `active: false` -- a verdict nobody
# reached. "We could not determine whether LSTM is active" and "LSTM is not
# active" are different answers, and the screen showed the second for both.
#
# It also reused `samples` for a different quantity: the success branch counts
# rows in the forecast series, the failure branch put the count of distinct
# days there instead. Same field, two meanings, no way to tell which.
#
# `days_remaining: 0` is the same trap as `drift_detected: false` -- it reads
# as "ready today". Both it and `active` are null when nothing was determined.


class LstmStatusOk(BaseModel):
    """Activation status was determined.

    `active` means "eligible by row count (samples >= threshold)". It does not
    say whether the fitted ensemble includes the LSTM: `lstm_in_ensemble` does,
    and is null when the fit failed and nothing was measured. `weights` and
    `models_active` describe that fitted ensemble, so they are empty when the
    fit failed; `reason_code` is `ensemble_fit_failed` in that case.
    """

    status: Literal["ok"]
    #: Eligible by row count: `samples >= threshold`. Not a statement about the
    #: fitted ensemble; see `lstm_in_ensemble`.
    active: bool
    #: Rows in the forecast series. Not the same as `unique_days_raw`.
    samples: int
    threshold: int
    days_remaining: int
    next_activation_date: Optional[str] = None
    models_active: List[str] = Field(default_factory=list)
    weights: Dict[str, float] = Field(default_factory=dict)
    #: Whether the fitted ensemble includes the LSTM. None if the fit failed.
    lstm_in_ensemble: Optional[bool] = None
    #: Observation-based eligibility; legacy `active` counts dense rows only.
    observed_samples: int = Field(ge=0)
    eligible_for_training: bool
    observations_remaining: int = Field(ge=0)
    unique_days_raw: int
    last_evaluation_date: Optional[str] = None
    message: str
    reason_code: Optional[str] = None


class LstmStatusUnavailable(BaseModel):
    """Status could not be determined. Served with 503, never 200.

    `active` and `days_remaining` are null rather than false and zero: both of
    those are claims, and on this branch nothing was measured to support them.
    `unique_days_raw` is still reported because the first query did succeed --
    it is the one thing this branch actually knows.
    """

    status: Literal["unavailable"]
    active: None = None
    samples: int = 0
    threshold: int
    days_remaining: None = None
    next_activation_date: None = None
    models_active: List[str] = Field(default_factory=list)
    weights: Dict[str, float] = Field(default_factory=dict)
    unique_days_raw: int
    last_evaluation_date: Optional[str] = None
    message: str
    reason_code: str


# --- POST /api/v1/mlops/drift/simulate --------------------------------------
#
# Sixth and last migration in the series begun by #239.
#
# The endpoint has always had two 200 bodies with different field sets: a
# simulation, and a debounce skip carrying only `status`, `reason` and
# `observations`. The frontend never read either -- its success handler
# discards the response and announces the mode it *asked for*, so a debounced
# call reported "Simulated stable" while nothing had been simulated. The client
# type declared `status: "simulated"` and nothing else, so the skip was
# invisible in types as well as at runtime.
#
# `mode` and `shift_sigma` are null on the skip. The caller named a mode; the
# server applied none, and reporting the requested one would describe work that
# did not happen.


class DriftSimulateOk(BaseModel):
    """Observations were replaced with a generated sample."""

    status: Literal["simulated"]
    mode: Literal["stable", "drift", "custom"]
    shift_sigma: float
    shifts: Dict[str, float]
    observations: int
    reason_code: Optional[str] = None


class DriftSimulateSkipped(BaseModel):
    """Nothing was simulated, and that is a legitimate 200.

    The endpoint debounces itself for two seconds. Being turned away is an
    answer about the request, not a failure -- so it stays 200, and says which
    of the two 200s it is.
    """

    status: Literal["skipped"]
    mode: None = None
    shift_sigma: None = None
    shifts: Dict[str, float] = Field(default_factory=dict)
    observations: int
    reason_code: str


class DriftSimulateUnavailable(BaseModel):
    """The observation store could not be reached. Served with 503.

    `drift_detector._r` is a real Redis client with no fallback, so an
    unreachable Redis raised out of the handler as an uncaught 500. Counting
    observations is impossible in that state, hence `observations: null` rather
    than 0 -- zero is a measurement.
    """

    status: Literal["unavailable"]
    mode: None = None
    shift_sigma: None = None
    shifts: Dict[str, float] = Field(default_factory=dict)
    observations: None = None
    reason_code: str


class DriftSimulateNotFitted(BaseModel):
    """No baseline exists, so there is nothing to simulate against. Served with 400.

    A refusal about the request, not a fault: the caller has an action, which
    is to fit the baseline. It keeps its 4xx rather than joining the 200 union
    precisely because the client has to treat it as an error branch.

    `reason_code` is the point of #250. The frontend used to tell this case
    apart by `msg.includes("fit baseline first")` -- rewording the sentence,
    adding a full stop or translating it would silently turn a helpful hint
    into "Simulate failed: ...". The prose stays in `detail` for display, and
    survives verbatim inside the JSON, so a browser still holding the previous
    bundle keeps matching it during a deploy.
    """

    status: Literal["not_fitted"]
    mode: None = None
    shift_sigma: None = None
    shifts: Dict[str, float] = Field(default_factory=dict)
    observations: int
    reason_code: str
    detail: str


DriftSimulateResponse = Annotated[
    Union[DriftSimulateOk, DriftSimulateSkipped],
    Field(discriminator="status"),
]


# --- POST /api/v1/predict/uncertainty ---------------------------------------
#
# Migration under docs/API_CONTRACT_ROADMAP.md §4, P1. The shape was already
# pinned at the test level in tests/test_uncertainty_contract.py before this
# model existed -- this adds the OpenAPI declaration the tests were
# substituting for, so the contract reaches /openapi.json and the frontend
# type it already has (web/src/api/types.ts: UncertaintyResponse) stops being
# a promise nobody but a test file checks.
#
# No business logic changes: fields, names and value ranges are copied from
# the handler's one unconditional return and from the existing test, not
# designed fresh. `app/api/calibration.py:predict_with_uncertainty` has no
# error branch of its own -- an unhandled exception still falls through to
# FastAPI's default 500, which this migration does not touch.


class UncertaintyPrediction(BaseModel):
    """Percentile summary of the RF forest's per-tree probabilities."""

    mean: float
    median: float
    lower_90: float = Field(..., description="5th percentile across trees.")
    upper_90: float = Field(..., description="95th percentile across trees.")


class UncertaintyTreeDistribution(BaseModel):
    """The same forest, described as a distribution rather than a summary."""

    std: float
    n_trees: int
    min: float
    max: float
    p5: float = Field(..., description="Identical to prediction.lower_90.")
    p95: float = Field(..., description="Identical to prediction.upper_90.")
    votes_for: int = Field(..., description="Number of trees whose probability >= 0.5 for the success class.")


class UncertaintyDetail(BaseModel):
    method: str
    mean: float
    std: float
    ci_90: Tuple[float, float]
    n_trees: int


class UncertaintyOk(BaseModel):
    """The serving forest and its vote distribution for one project.

    `confidence` and `reliability` are the same computed value under two
    names -- the handler sets both from one variable -- and both are declared
    here rather than one being derived, because collapsing them would assert
    a relationship the handler does not guarantee against a future edit.
    """

    model_identity: str
    probability: float
    prediction: UncertaintyPrediction
    tree_distribution: UncertaintyTreeDistribution
    confidence: Literal["high", "medium", "low"]
    uncertainty: UncertaintyDetail
    reliability: Literal["high", "medium", "low"]


# ---------------------------------------------------------------- ownership
#
# Explicit views of project rows. These routes used to serialise every ORM
# column, so adding `owner_user_id` to the table would have published every
# owner's UUID to every reader without anyone deciding it. A column reaches a
# response now only by being named here.
#
# `owner_user_id` and `data_scope` are set only on an administrator's view --
# the service interface where ownership is the point. The routes return these
# with `response_model_exclude_unset`, so for everyone else the two keys are
# absent, not null.

class EvaluationView(BaseModel):
    id: int
    name: Optional[str] = None
    budget: Optional[float] = None
    co2_reduction: Optional[float] = None
    social_impact: Optional[float] = None
    duration_months: Optional[int] = None
    total_score: Optional[float] = None
    environment_score: Optional[float] = None
    social_score: Optional[float] = None
    economic_score: Optional[float] = None
    success_probability: Optional[float] = None
    recommendation: Optional[str] = None
    risk_advice_conflict: bool = Field(
        default=False,
        description="Present when the legacy high-risk advice contradicts the stored risk category.",
    )
    risk_level: Optional[str] = None
    region: Optional[str] = None
    lat: Optional[float] = None
    lon: Optional[float] = None
    created_at: Optional[Any] = None
    saved_at_utc: Optional[datetime] = Field(
        default=None, description="Confirmed UTC save time. Null for records without a known timezone."
    )
    source_evaluation_id: Optional[int] = None
    variant_of_evaluation_id: Optional[int] = None
    calculation_provenance: Optional[Dict[str, Any]] = Field(
        default=None,
        description="Versioned snapshot of the inputs, methodology, source values and model identity used for this saved calculation. Null for legacy rows.",
    )
    owner_user_id: Optional[str] = None
    data_scope: Optional[str] = None


COMPARISON_NOTE_LIMIT = 240


class ComparisonNote(BaseModel):
    note: str | None


class ComparisonNoteUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    note: str | None = Field(max_length=COMPARISON_NOTE_LIMIT)
    previous_note: str | None = Field(max_length=COMPARISON_NOTE_LIMIT)

    @field_validator("note", "previous_note")
    @classmethod
    def normalize_note(cls, value: str | None) -> str | None:
        if value is None:
            return None
        text = " ".join(value.split())
        if any(unicode_category(char) in {"Cc", "Cs"} for char in text):
            raise ValueError("The conclusion must contain displayable text")
        return text or None


class ComparisonInput(BaseModel):
    label: str
    original: str
    variant: str


class ComparisonScore(ComparisonInput):
    change: str | None


class ComparisonEvidence(BaseModel):
    method_status: Literal["matching", "different", "unavailable"]
    scores: list[ComparisonScore]
    changes: list[ComparisonInput]
    excluded_inputs: list[str] = Field(default_factory=list)
    reference_changes: list[ComparisonInput] = Field(default_factory=list)
    review_points: list[str]


class SavedComparisonView(ComparisonNote):
    original: EvaluationView
    variant: EvaluationView
    evidence: ComparisonEvidence
    can_edit_note: bool


class EvaluationHistoryPage(BaseModel):
    items: List[EvaluationView]
    total: int
    limit: int
    offset: int


class PredictionLogView(BaseModel):
    id: int
    timestamp: Optional[Any] = None
    request_id: Optional[str] = None
    endpoint: Optional[str] = None
    model_version: Optional[str] = None
    budget: Optional[float] = None
    co2_reduction: Optional[float] = None
    social_impact: Optional[float] = None
    duration_months: Optional[int] = None
    category: Optional[str] = None
    region: Optional[str] = None
    prediction: Optional[int] = None
    probability: Optional[float] = None
    esg_total_score: Optional[float] = None
    confidence: Optional[float] = None
    latency_ms: Optional[float] = None
    owner_user_id: Optional[str] = None
    data_scope: Optional[str] = None


class HistoryDeleted(BaseModel):
    status: Literal["deleted"]
    id: int


class HistoryCleared(BaseModel):
    status: Literal["cleared"]
    #: Always "public". Saved pilot evaluations are not cleared in bulk; an
    #: administrator removes one by its id.
    scope: Literal["public"]
    deleted_count: int


class ProjectAccessTargetView(BaseModel):
    resource_type: str
    resource_id: int
    owner_user_id: Optional[str] = None
    data_scope: Optional[str] = None
    effect: str


class ProjectAccessEventView(BaseModel):
    id: str
    occurred_at: Any
    actor_user_id: str
    actor_username: str
    actor_role: str
    request_id: str
    action: str
    method: str
    route_template: str
    status_code: int
    outcome: str
    filters: Optional[Dict[str, Any]] = None
    returned_count: Optional[int] = None
    matched_count: Optional[int] = None
    affected_count: Optional[int] = None
    reason: Optional[str] = None
    targets: List[ProjectAccessTargetView]


class ProjectAccessLogPage(BaseModel):
    items: List[ProjectAccessEventView]
    total: int
    limit: int
    offset: int
