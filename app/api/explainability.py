import threading
from typing import Annotated, Dict

import numpy as np
import pandas as pd
import shap
from fastapi import APIRouter, HTTPException, Query
from pydantic import FiniteFloat, ValidationError, ValidatorFunctionWrapHandler, WrapValidator

from app.schemas import PROJECT_CO2_MAX
from app.validators import ProjectInput

router = APIRouter()

_explainer = None
_explainer_kind = None
_bg_df = None

FEATURE_COLS = [
    "budget", "co2_reduction", "social_impact", "duration_months",
    "budget_per_month", "co2_per_dollar", "efficiency_score",
    "impact_ratio", "budget_efficiency", "category_enc", "region_enc",
    "country_gdp_per_capita",
]

BASE_FEATURES = ["budget", "co2_reduction", "social_impact", "duration_months"]


def _resolve_state():
    from app.main import ensemble_model_v2, scaler_v2
    if ensemble_model_v2 is None or scaler_v2 is None:
        raise HTTPException(503, "ensemble_model_v2 / scaler not loaded")
    return ensemble_model_v2, scaler_v2


def _make_background(scaler, n=50):
    """The KernelExplainer's reference distribution, taken from the scaler.

    Every attribution `/explain/local` returns is measured *relative to this*.
    It used to be twelve hardcoded means and twelve hardcoded standard
    deviations, and measured against `models/scaler_v2.pkl` on 2026-09-21 the
    centre sat +99.45 sigma out on `budget_efficiency` and -7.02 on
    `social_impact`, with the spread wrong on nine of the twelve features --
    `budget` was 42,000 times too narrow, `budget_efficiency` fifty times too
    wide. Attributions against that reference describe a distribution the model
    never saw.

    A `StandardScaler` carries the training distribution exactly: `mean_` and
    `scale_` per feature, in `feature_names_in_` order, which
    `tests/test_the_shap_background_is_the_training_distribution.py` pins
    against `FEATURE_COLS`. There is nothing to guess.

    Still an approximation, and worth saying so: a Gaussian is a poor model of
    a distribution this skewed -- `budget` has a training mean of 9.9e7 against
    a spread of 7.9e8 -- so some draws are physically impossible, a negative
    budget among them. A sample of real rows would be better, and needs a
    decision about what serving code may read. What this fixes is the reference
    being in the wrong place entirely.
    """
    rng = np.random.RandomState(42)
    means = np.asarray(scaler.mean_, dtype=float)
    stds = np.asarray(scaler.scale_, dtype=float)
    raw = rng.normal(loc=means, scale=stds, size=(n, len(FEATURE_COLS)))
    df = pd.DataFrame(raw, columns=FEATURE_COLS)
    return scaler.transform(df), df


#: KernelExplainer keeps each call's samples, model outputs and intermediate
#: matrices on the instance (allocate() and run() assign them to self), and
#: this one instance is shared by every request in the process. Two calls at
#: once were measured returning one caller's contributions to the other, so a
#: call holds this lock from shap_values() to its last read of the result.
_EXPLAINER_LOCK = threading.Lock()


def _get_explainer():
    global _explainer, _explainer_kind, _bg_df
    if _explainer is not None:
        return _explainer, _explainer_kind, _bg_df
    model, scaler = _resolve_state()
    bg_scaled, bg_df = _make_background(scaler, n=50)
    _bg_df = bg_df
    _explainer = shap.KernelExplainer(model.predict_proba, bg_scaled)
    _explainer_kind = "kernel"
    return _explainer, _explainer_kind, _bg_df


@router.get("/explain/global", tags=["explainability"])
def explain_global(top_n: int = Query(10, ge=1, le=11), nsamples: int = 30):
    expl, kind, bg_df = _get_explainer()
    model, scaler = _resolve_state()
    sample_df = bg_df.head(20)
    sample_scaled = scaler.transform(sample_df)
    with _EXPLAINER_LOCK:
        sv = expl.shap_values(sample_scaled, nsamples=nsamples, silent=True)
    sv_arr = np.asarray(sv)
    if isinstance(sv, list):
        sv_arr = np.asarray(sv[1])
    elif sv_arr.ndim == 3:
        sv_arr = sv_arr[:, :, 1]
    importance = np.abs(sv_arr).mean(axis=0)
    if importance.ndim > 1:
        importance = importance.mean(axis=-1)
    order = np.argsort(importance)[::-1][:top_n]
    return {
        "explainer": kind,
        "samples": int(sample_scaled.shape[0]),
        "nsamples_per_row": nsamples,
        "top_features": [
            {"feature": FEATURE_COLS[i], "importance": float(importance[i])}
            for i in order
        ],
    }


def _measurements(raw: object, validate: ValidatorFunctionWrapHandler) -> Dict[str, float]:
    # Catch booleans before they become 0/1. Keep numeric strings and the
    # public number-map schema without echoing invalid project data.
    if isinstance(raw, dict) and any(isinstance(v, bool) for v in raw.values()):
        raise HTTPException(422, "Expected finite numeric measurements")
    try:
        return validate(raw)
    except (ValidationError, OverflowError):
        raise HTTPException(422, "Expected finite numeric measurements") from None


@router.post("/explain/local", tags=["explainability"])
def explain_local(
    features: Annotated[Dict[str, FiniteFloat], WrapValidator(_measurements)],
    top_n: Annotated[int, Query(ge=1)] = 10,
    nsamples: Annotated[int, Query(ge=1)] = 100,
):
    """Explain a numeric project on the 0–10 social scale, with CO₂ in tonnes/year.

    CO₂ must be within the same 0–10,000 range as the evaluation form.
    Additional numeric fields are listed as ignored.
    """
    missing = [f for f in BASE_FEATURES if f not in features]
    if missing:
        raise HTTPException(422, f"Missing required features: {missing}")

    # The legacy serving validator only sets a lower bound for CO₂.
    if features["co2_reduction"] > PROJECT_CO2_MAX:
        raise HTTPException(422, f"co2_reduction must be at most {PROJECT_CO2_MAX} tonnes/year")

    ignored = sorted(features.keys() - BASE_FEATURES)
    try:
        pi = ProjectInput(**{name: features[name] for name in BASE_FEATURES})
    except ValidationError as exc:
        fields = [str(error["loc"][0]) for error in exc.errors(include_input=False)]
        raise HTTPException(422, f"Invalid project measurements: {', '.join(fields)}") from None

    expl, kind, _ = _get_explainer()
    model, scaler = _resolve_state()

    from app.main import make_features_v2_raw
    df_raw = make_features_v2_raw(pi, category="Solar Energy", region="Europe")

    # Scale the raw features
    Xs = scaler.transform(df_raw)

    # Compute SHAP on scaled input
    with _EXPLAINER_LOCK:
        sv = expl.shap_values(Xs, nsamples=nsamples, silent=True)
        base = expl.expected_value
    sv_arr = np.asarray(sv)
    if isinstance(sv, list):
        sv_arr = np.asarray(sv[1])
    elif sv_arr.ndim == 3:
        sv_arr = sv_arr[:, :, 1]  # take class-1 contributions
    contrib = sv_arr[0]
    if contrib.ndim > 1:
        contrib = contrib[:, -1]
    if hasattr(base, "__len__"):
        base = float(base[1])

    # Compute prediction on SCALED input (same as serving)
    df_scaled = pd.DataFrame(Xs, columns=FEATURE_COLS)
    pred_proba = float(model.predict_proba(df_scaled)[0][1])

    order = np.argsort(np.abs(contrib))[::-1][:top_n]
    return {
        "explainer": kind,
        "base_value": float(base),
        "prediction_proba": pred_proba,
        "prediction": pred_proba,
        "ignored_features": ignored,
        "top_contributions": [
            {
                "feature": FEATURE_COLS[i],
                "scaled_value": float(Xs[0, i]),
                "raw_value": float(df_raw.iloc[0, i]),
                "shap": float(contrib[i]),
                "shap_value": float(contrib[i]),
                "direction": "neutral" if contrib[i] == 0 else ("up" if contrib[i] > 0 else "down"),
            }
            for i in order
        ],
    }
