from typing import Annotated, Optional
from fastapi import APIRouter, Depends, HTTPException, Response
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field, ValidationError, WrapValidator
import csv, hashlib, io, json, os, time
import numpy as np
import torch
from app.prom_metrics import sora_prediction_latency, sora_predictions_total

from app.auth import UserInfo, optional_auth, require_auth
from app.auth import refuse_specialist
from app.api.evaluate import MetricProject, NO_STORE
from app.api.explain import verified_explanation
from app.schemas import NeuralNetworkUnavailable
from app.validators import ProjectInput as LegacyProjectInput, binary_probability
from app.mlflow_tracking import log_prediction
from app.middleware import METRICS
from app.redis_cache import CACHE_NAMESPACE, cache_get, cache_set
from app.security.spreadsheet import neutralize_cell

router = APIRouter()


def _private(caller) -> bool:
    """A signed-in call keeps its inputs out of every shared store.

    The prediction cache is shared by every caller with the same payload, the
    MLflow input log is one experiment for the whole platform, and
    `data/predictions_log.csv` is served by /predictions/history to anyone
    signed in. A specialist's project inputs belong in none of them, so a call
    carrying a valid Bearer -- any role -- uses none of them: no cache read, no
    cache write, no MLflow input event, no CSV row. Technical counters (count,
    latency) are kept; they carry no input and no result.

    isinstance rather than `is not None`, so a handler called directly in a
    test, where the parameter holds the Depends marker, behaves as anonymous.
    """
    return isinstance(caller, UserInfo)

def _cache_key(prefix: str, payload) -> str:
    # A stable digest, not hash(str(...)) (#325). Python salts str hashing per
    # process and PYTHONHASHSEED is unset, so hash() gave a different key in each
    # gunicorn worker and after every restart -- a cached result was only ever
    # found by the worker that wrote it. sha256 over canonical JSON is stable
    # across processes and independent of the payload dict's insertion order.
    # Under CACHE_NAMESPACE so the invalidation routes reach these keys and a
    # flush never touches a lock.
    canonical = json.dumps(payload, sort_keys=True, default=str, separators=(",", ":"))
    digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    return f"{CACHE_NAMESPACE}{prefix}:{digest}"



class CompareRequest(BaseModel, extra="forbid"):
    projects: list[MetricProject] = Field(min_length=1)


def _comparison_request(value, handler):
    # A default validation report can echo an entire batch or an extra field.
    try:
        return handler(value)
    except ValidationError:
        raise HTTPException(422, "Expected a non-empty list of projects", headers=NO_STORE) from None


def _to_legacy(p):
    return LegacyProjectInput(
        budget=p.budget,
        co2_reduction=p.co2_reduction,
        social_impact=p.social_impact,
        duration_months=p.duration_months,
    )


def _snapshot_threshold(current):
    if current is None or current.model is None or current.scaler is None:
        raise HTTPException(503, "Prediction unavailable", headers=NO_STORE)
    threshold = current.best_threshold
    if (isinstance(threshold, bool) or not isinstance(threshold, (int, float, np.integer, np.floating))
            or not 0 <= threshold <= 1):
        raise HTTPException(503, "Prediction unavailable", headers=NO_STORE)
    return float(threshold)


def _snapshot_features(m, legacy, current):
    try:
        return m.make_features(legacy, feature_scaler=current.scaler)
    except (AttributeError, TypeError, ValueError, ArithmeticError, RuntimeError):
        raise HTTPException(503, "Prediction unavailable", headers=NO_STORE) from None


def _nn_forward(nn_model, feats):
    try:
        x = torch.tensor(feats.values, dtype=torch.float32)
        nn_model.eval()
        with torch.no_grad():
            output = nn_model(x)
            if not torch.is_floating_point(output) or output.shape != (1, 1):
                raise ValueError
            probability = float(output.item())
            if not 0 <= probability <= 1:
                raise ValueError
            return probability
    except (AttributeError, IndexError, TypeError, ValueError, ArithmeticError, RuntimeError):
        raise HTTPException(503, "Neural probability unavailable", headers=NO_STORE) from None


def _base_probabilities(rf_model, xgb_model, nn_model, feats_9, feats_7):
    """The probability from each model that is loaded, keyed as `base_models`.

    The neural network is included only when its weights were loaded (#320). It
    used to be averaged in unconditionally, so on every environment without
    `pytorch_mlp.pth` a third of each blended probability came from a random
    network. The three routes that blend share this so none can drift back.

    XGBoost is excluded (FINDING-9): it was trained on scaled features but
    receives unscaled ones, so it returns a constant 93.73% for every project.
    The PDF report, stacking, and compare routes all used to blend it in, which
    pulled probabilities toward that constant regardless of project quality.
    """
    try:
        probabilities = {"rf": binary_probability(rf_model, feats_9)}
    except ValueError:
        raise HTTPException(503, "Model probability unavailable", headers=NO_STORE) from None
    if nn_model is not None:
        probabilities["nn"] = _nn_forward(nn_model, feats_9)
    return probabilities


def _blend(probabilities):
    return float(sum(probabilities.values()) / len(probabilities))


_NEURAL_UNAVAILABLE = NeuralNetworkUnavailable(
    reason_code="neural_network_unavailable",
    detail="The neural network has no loaded weights; no prediction was made.",
)


@router.post("/predict")
def predict_project(project: MetricProject, response: Response, caller: Optional[UserInfo] = Depends(optional_auth)):
    """Supply budget, CO2 reduction, social impact and duration for one project.

    Estimate an administrative proxy. The legacy interval is a fixed band of
    five percentage points on each side, clipped to 0–100. Its coverage and the
    probability of actual project success have not been independently validated.
    """
    import app.main as m

    response.headers.update(NO_STORE)
    current, ensemble = m.champion, m.ensemble_model_v2
    threshold = _snapshot_threshold(current)
    identity = m.model_identity(current.model, current)
    version = m.ensemble_model_v2_revision if ensemble is not None else None
    private = _private(caller)
    start = time.perf_counter()
    legacy = _to_legacy(project)
    feats = _snapshot_features(m, legacy, current)
    try:
        second = None
        if ensemble is not None:
            if m.scaler_v2 is None:
                raise ValueError
            second = m.make_features_v2(legacy, project.category, project.region)
    except (AttributeError, TypeError, ValueError, ArithmeticError, RuntimeError):
        raise HTTPException(503, "Prediction unavailable", headers=NO_STORE) from None

    # Version and transformed values also separate quarters, changed country
    # inputs and model reloads. Unknown revisions cannot share a prediction.
    ck = None
    if not private and identity != "unknown" and (ensemble is None or version):
        ck = _cache_key("predict", {
            "project": project.model_dump(), "model": identity, "threshold": threshold,
            "features": feats.values.tolist(), "ensemble": version,
            "features_v2": second.values.tolist() if second is not None else None,
        })
        cached = cache_get(ck)
        if cached:
            return {**cached, "cached": True}

    try:
        proba = binary_probability(current.model, feats)
        secondary = binary_probability(ensemble, second) if ensemble is not None else proba
    except ValueError:
        raise HTTPException(503, "Model probability unavailable", headers=NO_STORE) from None
    prediction = int(proba >= threshold)
    prob_v2 = round(secondary * 100, 2)
    prob_pct = round(proba * 100, 2)
    confidence = "high" if prob_pct >= 90 else "medium" if prob_pct >= 70 else "low"
    confidence_interval = [max(0.0, round(prob_pct - 5.0, 2)), min(100.0, round(prob_pct + 5.0, 2))]

    _lat = round((time.perf_counter() - start) * 1000, 2)
    sora_prediction_latency.observe(_lat)
    sora_predictions_total.labels(model="rf").inc()
    result = {
        "prediction": prediction,
        "probability": prob_pct,
        "probability_v2": prob_v2,
        "confidence": confidence,
        "confidence_interval": confidence_interval,
        "model": "RandomForest",
        "model_identity": identity,
        "threshold": threshold,
        "probability_v2_source": "ensemble_v2" if ensemble is not None else "rf_fallback",
        "probability_target": "administrative_proxy",
        "outcome_validated": False,
        "confidence_interval_method": "fixed_margin_5pp",
        "inference_time_ms": _lat,
    }
    if not private:
        if ck is not None:
            cache_set(ck, result)
        log_prediction("RandomForest", project.model_dump(), prediction, result["probability"])
        _log_csv(project)
    METRICS["predictions_total"] = METRICS.get("predictions_total", 0) + 1
    return result


@router.post(
    "/predict/neural",
    responses={
        503: {
            "model": NeuralNetworkUnavailable,
            "description": "The neural network or its prediction is unavailable.",
        }
    },
)
def predict_neural(project: MetricProject, response: Response, caller: Optional[UserInfo] = Depends(optional_auth)):
    import app.main as m

    response.headers.update(NO_STORE)
    current, network = m.champion, m.nn_model
    if network is None:
        return JSONResponse(status_code=503, content=_NEURAL_UNAVAILABLE.model_dump(), headers=NO_STORE)

    # No stable revision identifies the network's weights across workers.
    # Neither a neural result nor a blend containing it can be shared.
    start = time.perf_counter()
    try:
        threshold = _snapshot_threshold(current)
        feats = _snapshot_features(m, _to_legacy(project), current)
        p = _nn_forward(network, feats)
    except HTTPException as error:
        if error.status_code != 503:
            raise
        return JSONResponse(status_code=503, headers=NO_STORE, content={
            "reason_code": _NEURAL_UNAVAILABLE.reason_code, "detail": error.detail,
        })
    prediction = int(p >= threshold)

    _lat = round((time.perf_counter() - start) * 1000, 2)
    sora_prediction_latency.observe(_lat)
    sora_predictions_total.labels(model="nn").inc()
    result = {
        "prediction": prediction,
        "probability": round(p * 100, 2),
        "model": "NeuralNet",
        "threshold": threshold,
        "probability_target": "administrative_proxy",
        "outcome_validated": False,
        "inference_time_ms": _lat,
    }
    if not _private(caller):
        log_prediction("NeuralNet", project.model_dump(), prediction, result["probability"])
    METRICS["predictions_total"] = METRICS.get("predictions_total", 0) + 1
    return result


@router.post("/predict/stacking")
def predict_stacking(project: MetricProject, response: Response, caller: Optional[UserInfo] = Depends(optional_auth)):
    import app.main as m

    response.headers.update(NO_STORE)
    current, network = m.champion, m.nn_model
    threshold = _snapshot_threshold(current)
    private = _private(caller)
    start = time.perf_counter()
    feats = _snapshot_features(m, _to_legacy(project), current)
    identity = m.model_identity(current.model, current)
    ck = None
    if not private and network is None and identity != "unknown":
        ck = _cache_key("stacking:rf", {
            "project": project.model_dump(), "model": identity,
            "threshold": threshold, "features": feats.values.tolist(),
        })
        cached = cache_get(ck)
        if cached:
            return {**cached, "cached": True}

    probabilities = _base_probabilities(current.model, None, network, feats, None)
    ens_p = _blend(probabilities)
    prediction = int(ens_p >= threshold)

    _lat = round((time.perf_counter() - start) * 1000, 2)
    sora_prediction_latency.observe(_lat)
    sora_predictions_total.labels(model="stacking").inc()
    result = {
        "prediction": prediction,
        "probability": round(ens_p * 100, 2),
        "base_models": {name: round(p * 100, 2) for name, p in probabilities.items()},
        "threshold": threshold,
        "forest_identity": identity,
        "probability_target": "administrative_proxy",
        "outcome_validated": False,
        "model": "StackingEnsemble",
        "inference_time_ms": _lat,
    }
    if not private:
        if ck is not None:
            cache_set(ck, result)
        log_prediction("StackingEnsemble", project.model_dump(), prediction, result["probability"])
    METRICS["predictions_total"] = METRICS.get("predictions_total", 0) + 1
    return result


@router.post("/predict/compare")
def predict_compare(req: Annotated[CompareRequest, WrapValidator(_comparison_request)], response: Response):
    """Rank projects by an administrative proxy, without validating real outcomes.

    Each row needs budget, CO2 reduction, social impact and duration. One
    invalid row prevents the entire ranking.
    """
    import app.main as m

    response.headers.update(NO_STORE)
    # A reload between rows must not move one project to a different scale.
    current, network = m.champion, m.nn_model
    threshold = _snapshot_threshold(current)
    results = []
    for p in req.projects:
        feats = _snapshot_features(m, _to_legacy(p), current)
        probabilities = _base_probabilities(current.model, None, network, feats, None)
        ens_p = _blend(probabilities)
        prediction = int(ens_p >= threshold)

        results.append({
            "name": p.name,
            "prediction": prediction,
            "probability": round(ens_p * 100, 2),
            "base_models": {name: round(v * 100, 2) for name, v in probabilities.items()},
        })

    results_sorted = sorted(results, key=lambda x: x["probability"], reverse=True)
    METRICS["predictions_total"] = METRICS.get("predictions_total", 0) + len(req.projects)

    def per_model(key):
        return {"results": [{"name": r["name"], "probability": r["base_models"][key]} for r in results_sorted]}

    comparison = {
        "threshold": threshold,
        "forest_identity": m.model_identity(current.model, current),
        "probability_target": "administrative_proxy",
        "outcome_validated": False,
        "projects": results_sorted,
        "RandomForest": per_model("rf"),
    }
    # XGBoost removed (FINDING-9): it returns a constant 93.73% for every
    # project, so comparing it is meaningless.
    # Omitted, not nulled, when the network has no weights (#320, as #316).
    if network is not None:
        comparison["NeuralNet"] = per_model("nn")
    comparison["StackingEnsemble"] = {
        "results": [{"name": r["name"], "probability": r["probability"]} for r in results_sorted]
    }
    return comparison


@router.post("/shap")
def shap_explain(project: MetricProject, response: Response):
    """Return all nine forest effects in input order, in probability units."""
    explanation = verified_explanation(project, prebuilt=True)
    response.headers.update(NO_STORE)
    return {"feature_names": explanation.names, "shap_values": explanation.effects.tolist()}


# Not a personal journal: `data/predictions_log.csv` has no owner column, and
# every signed-in reader sees all of it. A specialist is kept off both routes.
@router.get("/predictions/history",
            dependencies=[Depends(require_auth), Depends(refuse_specialist)])
def predictions_history():
    from app.main import PRED_LOG
    if not PRED_LOG:
        raise HTTPException(status_code=500, detail="Prediction log path not configured")
    if not os.path.exists(PRED_LOG):
        return []
    with open(PRED_LOG, "r") as f:
        rows = list(csv.DictReader(f))
    return rows


@router.get("/predictions/export/csv",
            dependencies=[Depends(require_auth), Depends(refuse_specialist)])
def export_predictions_csv():
    from app.main import PRED_LOG
    if not PRED_LOG or not os.path.exists(PRED_LOG):
        raise HTTPException(status_code=404, detail="No prediction log found")

    # Read and neutralize CSV cells
    output = io.StringIO()
    with open(PRED_LOG, "r") as f:
        reader = csv.reader(f)
        writer = csv.writer(output)
        for row in reader:
            # Neutralize each cell (treating all as text for safety)
            neutralized = [neutralize_cell(str(cell)) if cell else "" for cell in row]
            writer.writerow(neutralized)

    output.seek(0)
    return StreamingResponse(
        io.BytesIO(output.getvalue().encode()),
        media_type="text/csv",
        headers={"Content-Disposition": "attachment; filename=sora_predictions_log.csv"},
    )


import os as _os, csv as _csv
from app.paths import data_dir as _data_dir
_PRED_LOG = _os.path.join(_data_dir(), 'predictions_log.csv')
def _log_csv(_project):
    _d = _project.model_dump()
    _row = {'budget': _d.get('budget_usd', _d.get('budget')), 'co2_reduction': _d.get('co2_reduction_tons_per_year', _d.get('co2_reduction')), 'social_impact': _d.get('social_impact_score', _d.get('social_impact')), 'duration_months': _d.get('project_duration_months', _d.get('duration_months'))}
    _new = not _os.path.exists(_PRED_LOG)
    _os.makedirs(_os.path.dirname(_PRED_LOG), exist_ok=True)
    with open(_PRED_LOG, 'a', newline='') as _f:
        _w = _csv.DictWriter(_f, fieldnames=list(_row))
        if _new: _w.writeheader()
        _w.writerow(_row)
