from fastapi import APIRouter, Depends, HTTPException, Query, Security
from fastapi.responses import JSONResponse
from app.auth import require_admin, require_api_key
from app.schemas import (
    DriftSimulateNotFitted,
    DriftSimulateOk,
    DriftSimulateResponse,
    DriftSimulateSkipped,
    DriftSimulateUnavailable,
)
import math
import numpy as np
import pandas as pd
import os
import logging
import random
from typing import Optional
from app.drift_detection import drift_detector
from app.paths import data_dir
from app.api.monitoring_dependency import redis_unavailable

router = APIRouter()
logger = logging.getLogger(__name__)

NUM_FEATURES = ["budget", "co2_reduction", "social_impact", "duration_months",
                "budget_per_month", "co2_per_dollar", "efficiency_score"]


def invalid_baseline_data():
    return JSONResponse(
        status_code=422,
        headers={"Cache-Control": "no-store"},
        content={
            "reason_code": "invalid_baseline_data",
            "detail": "The training data cannot provide a usable reference sample.",
        },
    )


@router.post("/mlops/drift/baseline/fit", tags=["mlops"],
             dependencies=[Depends(require_admin)])
@redis_unavailable
def fit_baseline():
    """Replace the reference using only the platform's own training data.

    The caller cannot select a path. Validate the entire candidate before
    changing either part of the shared reference.
    """
    csv_path = os.path.join(data_dir(), "projects.csv")
    try:
        df = pd.read_csv(csv_path)
    except FileNotFoundError:
        raise HTTPException(404, "training data not found") from None
    except (pd.errors.EmptyDataError, pd.errors.ParserError, UnicodeDecodeError):
        return invalid_baseline_data()

    baseline = {}
    used = []
    for c in NUM_FEATURES:
        if c not in df.columns:
            continue
        values = df[c].dropna()
        if values.empty:
            continue
        # The sample deviation needs two observations. NaN is truthy, so
        # "std() or epsilon" does not protect a single-observation column.
        if (len(values) < 2 or pd.api.types.is_bool_dtype(values)
                or not pd.api.types.is_numeric_dtype(values)):
            return invalid_baseline_data()
        try:
            with np.errstate(over="raise", invalid="raise"):
                mean = float(values.mean())
                std = float(values.std())
        except FloatingPointError:
            return invalid_baseline_data()
        if not math.isfinite(mean) or not math.isfinite(std):
            return invalid_baseline_data()
        baseline[f"{c}_mean"] = mean
        baseline[f"{c}_std"] = std or 1e-9
        used.append(c)

    if not used:
        return invalid_baseline_data()
    samples = int(df[used].notna().any(axis=1).sum())
    drift_detector.replace_baseline(baseline, samples)
    return {
        "status": "ok",
        "samples": samples,
        "n_samples": samples,
        "features": used,
        "baseline_keys": sorted(baseline.keys()),
    }


@router.post("/mlops/drift/observe", tags=["mlops"])
def observe(
    features: dict,
    _key: dict = Security(require_api_key),
):
    # Convert social_impact to model scale if present. Clients send 0-10, but
    # the baseline is fitted from data/projects.csv (0-100 scale).
    if "social_impact" in features:
        from app.scales import social_impact_to_model
        features = dict(features)  # copy to avoid mutating caller's dict
        features["social_impact"] = social_impact_to_model(features["social_impact"])

    drift_detector.add_observation(features)
    return {"status": "ok", "observations": drift_detector.count()}


@router.get("/mlops/drift/baseline", tags=["mlops"])
@redis_unavailable
def baseline_status():
    base = drift_detector.get_baseline()
    fitted = bool(base)
    keys = sorted(base.keys()) if fitted else []
    n_features = len([k for k in keys if k.endswith("_mean")])
    n_samples_fit = drift_detector.get_baseline_n() if fitted else 0
    return {
        "fitted": fitted,
        "exists": fitted,
        "n_samples": n_samples_fit,
        "observations": drift_detector.count(),
        "n_features": n_features,
        "feature_count": n_features,
        "baseline_keys": keys,
    }


@router.delete("/mlops/drift/baseline", tags=["mlops"],
               dependencies=[Depends(require_admin)])
def reset_baseline():
    drift_detector.set_baseline({})
    drift_detector._r.delete(drift_detector._k_obs)
    drift_detector.set_baseline_n(0)
    return {"status": "reset"}


def _gen_observation(base: dict, shifts: dict) -> dict:
    obs = {}
    for f in NUM_FEATURES:
        m = base.get(f"{f}_mean")
        s = base.get(f"{f}_std", 1.0) or 1.0
        if m is None:
            continue
        shift = shifts.get(f, 0.0)
        obs[f] = m + shift * s + random.gauss(0, s * 0.3)
    return obs


@router.post(
    "/mlops/drift/simulate",
    tags=["mlops"],
    dependencies=[Depends(require_admin)],
    response_model=DriftSimulateResponse,
    responses={
        400: {"model": DriftSimulateNotFitted, "description": "No baseline has been fitted, so there is nothing to simulate against."},
        503: {"model": DriftSimulateUnavailable, "description": "The observation store could not be reached."},
    },
    summary="Replace the observation window with a generated sample",
)
def simulate_drift(
    mode: Optional[str] = Query(None, pattern="^(stable|drift|custom)$"),
    shift: float = 5.0,
    n: int = 80,
):
    """Overwrite the drift observation window with generated data.

    **Destructive**: this deletes `drift:observations` and refills it. It is a
    development and demonstration tool, not something to point at a system whose
    observations matter.

    Two 200s, distinguished since this contract was declared (#239 series): a
    simulation, and a debounce skip. They used to differ only by which keys
    happened to be present, and the frontend read neither -- its success handler
    announced the mode it had asked for, so a skipped call still said
    "Simulated stable".
    """
    try:
        base = drift_detector.get_baseline()
    except Exception as exc:
        # `drift_detector._r` is a real Redis client with no fallback, so this
        # used to leave the handler as an uncaught 500. An unreachable store is
        # a fault, and it is not a simulation that happened to do nothing.
        logger.warning("drift simulate unavailable: %s", type(exc).__name__)
        return JSONResponse(
            status_code=503,
            content=DriftSimulateUnavailable(
                status="unavailable", reason_code="observation_store_unavailable"
            ).model_dump(),
        )
    if not base:
        # The phrase is preserved **verbatim** inside the body. A browser still
        # holding the previous bundle distinguishes this case by
        # `msg.includes("fit baseline first")` over the raw response text, and
        # that keeps working while `reason_code` is what new clients read
        # (#250). The count is real: the store answered above, so zero here
        # would be a measurement rather than an absence.
        return JSONResponse(
            status_code=400,
            content=DriftSimulateNotFitted(
                status="not_fitted",
                observations=drift_detector.count(),
                reason_code="baseline_not_fitted",
                detail="fit baseline first",
            ).model_dump(),
        )

    if not drift_detector._r.set("drift:last_sim", "1", nx=True, ex=2):
        return DriftSimulateSkipped(
            status="skipped",
            observations=drift_detector.count(),
            reason_code="debounced",
        )

    if mode == "stable":
        shifts = {f: 0.0 for f in NUM_FEATURES}
        applied_shift = 0.0
    elif mode == "drift":
        shifts = {"budget": 5.0, "co2_reduction": -3.0, "social_impact": 3.0}
        applied_shift = 5.0
    else:
        shifts = {"budget": shift}
        applied_shift = shift

    drift_detector._r.delete(drift_detector._k_obs)
    for _ in range(n):
        drift_detector.add_observation(_gen_observation(base, shifts))

    try:
        if mode == "drift":
            drift_detector.check_drift()
    except Exception as _e:
        logger.warning("sim hook failed: %s", _e)

    return DriftSimulateOk(
        status="simulated",
        mode=mode or "custom",
        shift_sigma=applied_shift,
        shifts=shifts,
        observations=drift_detector.count(),
        reason_code=None,
    )
