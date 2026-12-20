"""Calibration & uncertainty endpoints for thesis."""
import io
import math

from fastapi import Response
import os, pickle, json
import numpy as np
import pandas as pd
from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse

from app.paths import data_dir, models_dir
from app.schemas import PROJECT_CO2_MAX, UncertaintyOk

router = APIRouter(tags=["calibration"])

# Maximum rows to evaluate (performance bound: each endpoint <15s)
MAX_RELIABILITY_ROWS = 200


def _validate_social_impact_api_scale(project: dict):
    """Extract and validate social_impact from raw dict on API scale (0-10).

    Reads 'social_impact' or 'social_impact_score' (whichever is present),
    coerces to float, and validates 0-10 range. Returns the float value or None.
    When neither key is present, returns None (not an error: handlers' defaults apply).
    Raises HTTPException 422 on type error or out-of-range.
    """
    # Try both field names; if neither present, return None (handlers use their defaults)
    if "social_impact" in project:
        key = "social_impact"
    elif "social_impact_score" in project:
        key = "social_impact_score"
    else:
        return None  # Not an error: handlers' existing defaults apply

    raw_value = project[key]
    try:
        si = float(raw_value)
    except (TypeError, ValueError):
        raise HTTPException(422, f"{key} must be numeric, got {type(raw_value).__name__}: {raw_value}")

    if si < 0 or si > 10:
        raise HTTPException(422, f"{key} must be 0-10, got {si}")

    return si


@router.get("/model/reliability-diagram")
def reliability_diagram():
    import app.main as m
    # A bare Figure, never registered with pyplot (see app/pyplot_lock.py).
    from matplotlib.figure import Figure
    from sklearn.calibration import calibration_curve

    csv_path = os.path.join(data_dir(), "projects.csv")
    if not os.path.exists(csv_path):
        raise HTTPException(404, "Training data not found")

    df = pd.read_csv(csv_path)
    # Sample at most MAX_RELIABILITY_ROWS for performance
    if len(df) > MAX_RELIABILITY_ROWS:
        df = df.sample(MAX_RELIABILITY_ROWS, random_state=42)

    from app.validators import ProjectInput as PI

    # Build features per row (keep try/except semantics), collect for batching
    feats_v1_list, feats_v2_list, labels = [], [], []
    # Pre-load calibrated model once
    cal_path = os.path.join(models_dir(), "ensemble_model_v2_cal.pkl")
    cal_model = None
    if os.path.exists(cal_path) and m.ensemble_model_v2:
        with open(cal_path, "rb") as f:
            cal_model = pickle.load(f)
    from app.scales import social_impact_from_training
    for _, row in df.iterrows():
        try:
            # Training rows are on model scale (0-100); convert to API scale (0-10) for validator
            p = PI(budget=row.get("budget", 10000), co2_reduction=row.get("co2_reduction", 50),
                   social_impact=social_impact_from_training(row.get("social_impact", 50)), duration_months=row.get("duration_months", 12))
            feats = m.make_features(p)

            cat = row.get("category", "Solar Energy") if "category" in row else "Solar Energy"
            reg = row.get("region", "Europe") if "region" in row else "Europe"
            feats2 = m.make_features_v2(p, cat, reg) if m.ensemble_model_v2 else None

            feats_v1_list.append(feats)
            feats_v2_list.append(feats2)
            labels.append(int(row.get("success", row.get("is_successful", 0))))
        except Exception:
            continue

    if len(labels) < 20:
        raise HTTPException(500, "Not enough valid samples")

    # Batch predictions: concat frames, call each model once
    X_v1 = pd.concat(feats_v1_list, ignore_index=True)
    probas_v1 = m.rf_model.predict_proba(X_v1)[:, 1].tolist()

    if m.ensemble_model_v2:
        X_v2 = pd.concat(feats_v2_list, ignore_index=True)
        probas_v2 = m.ensemble_model_v2.predict_proba(X_v2)[:, 1].tolist()
    else:
        probas_v2 = probas_v1

    if cal_model is not None and m.ensemble_model_v2:
        probas_cal = cal_model.predict_proba(X_v2)[:, 1].tolist()
    else:
        probas_cal = probas_v2

    y = np.array(labels)
    fig = Figure(figsize=(14, 6))
    axes = fig.subplots(1, 2)

    ax = axes[0]
    for name, probs, color, ls in [
        ("RF v1", probas_v1, "#e74c3c", "--"),
        ("Stacking v2", probas_v2, "#3498db", "-"),
        ("Calibrated v2", probas_cal, "#2ecc71", "-"),
    ]:
        prob_true, prob_pred = calibration_curve(y, probs, n_bins=8, strategy="uniform")
        ax.plot(prob_pred, prob_true, marker="o", label=name, color=color, linestyle=ls, linewidth=2)

    ax.plot([0, 1], [0, 1], "k--", alpha=0.5, label="Perfect calibration")
    ax.set_xlabel("Mean predicted probability", fontsize=12)
    ax.set_ylabel("Fraction of positives", fontsize=12)
    ax.set_title("Reliability Diagram", fontsize=14, fontweight="bold")
    ax.legend(loc="lower right")
    ax.grid(True, alpha=0.3)

    ax2 = axes[1]
    ax2.hist(probas_v1, bins=20, alpha=0.4, label="RF v1", color="#e74c3c")
    ax2.hist(probas_v2, bins=20, alpha=0.4, label="Stacking v2", color="#3498db")
    ax2.hist(probas_cal, bins=20, alpha=0.4, label="Calibrated v2", color="#2ecc71")
    ax2.set_xlabel("Predicted probability", fontsize=12)
    ax2.set_ylabel("Count", fontsize=12)
    ax2.set_title("Prediction Distribution", fontsize=14, fontweight="bold")
    ax2.legend()
    ax2.grid(True, alpha=0.3)

    fig.tight_layout()
    # Rendered into memory: a GET does not rewrite a tracked file in data/.
    png = io.BytesIO()
    fig.savefig(png, format="png", dpi=150, bbox_inches="tight")

    from sklearn.metrics import brier_score_loss, log_loss, roc_auc_score
    metrics = {}
    for name, probs in [("rf_v1", probas_v1), ("stacking_v2", probas_v2), ("calibrated_v2", probas_cal)]:
        metrics[name] = {
            "brier_score": round(brier_score_loss(y, probs), 4),
            "log_loss": round(log_loss(y, probs), 4),
            "auc_roc": round(roc_auc_score(y, probs), 4),
        }

    return Response(png.getvalue(), media_type="image/png",
                    headers={"Content-Disposition": 'attachment; filename="reliability_diagram.png"',
                             "X-Metrics": json.dumps(metrics), "X-Samples": str(len(labels))})


@router.post("/predict/uncertainty", response_model=UncertaintyOk)
def predict_with_uncertainty(project: dict):
    """RF tree-variance uncertainty for one prediction.

    Capture one loaded model and its scaler for the prediction, tree votes
    and reported identity.
    """
    # Validate social_impact is on API scale (0-10) and convert string to float
    si = _validate_social_impact_api_scale(project)
    if si is not None:
        project["social_impact"] = si  # Ensure it's float for downstream code

    import app.main as m
    from app.schemas import ProjectInput as Project
    from app.validators import ProjectInput as PI

    # The body is a plain dict, so FastAPI validates nothing and a value the
    # model refuses used to escape as a 500 -- with the value in the
    # exception text. Refuse it as a 422 that does not echo the input.
    from fastapi.exceptions import RequestValidationError
    from pydantic import ValidationError
    try:
        p = Project(**project)
        legacy = PI(budget=p.budget, co2_reduction=p.co2_reduction,
                    social_impact=p.social_impact, duration_months=p.duration_months)
    except ValidationError as exc:
        raise RequestValidationError(
            exc.errors(include_input=False, include_url=False, include_context=False)) from None

    current = m.champion
    model = current.model
    feats = m.make_features(legacy, feature_scaler=current.scaler)
    base_proba = float(model.predict_proba(feats)[0][1])

    values = feats.values if hasattr(feats, "values") else feats
    tree_preds = np.array([tree.predict_proba(values)[0][1] for tree in model.estimators_])
    n_trees = len(tree_preds)

    median = float(np.median(tree_preds))
    lo = float(np.percentile(tree_preds, 5))
    hi = float(np.percentile(tree_preds, 95))
    std = float(np.std(tree_preds))
    confidence = "high" if std < 0.1 else "medium" if std < 0.2 else "low"
    votes_for = int(np.sum(tree_preds >= 0.5))

    return {
        "model_identity": m.model_identity(model, current),
        "probability": round(base_proba * 100, 2),
        "prediction": {
            "mean": float(np.mean(tree_preds)),
            "median": median,
            "lower_90": lo,
            "upper_90": hi,
        },
        "tree_distribution": {
            "std": std,
            "n_trees": n_trees,
            "min": float(np.min(tree_preds)),
            "max": float(np.max(tree_preds)),
            "p5": lo,
            "p95": hi,
            "votes_for": votes_for,
        },
        "confidence": confidence,
        "uncertainty": {
            "method": "RF tree variance",
            "mean": round(float(np.mean(tree_preds)) * 100, 2),
            "std": round(std * 100, 2),
            "ci_90": [round(lo * 100, 2), round(hi * 100, 2)],
            "n_trees": n_trees,
        },
        "reliability": confidence,
    }


def _comparison_probability(model, features) -> float:
    """Validate class 1 before rounding, which can hide out-of-range values."""
    try:
        value = model.predict_proba(features)[0][1]
    except (AttributeError, IndexError, KeyError, TypeError, ValueError, OverflowError):
        raise HTTPException(503, "Model probability unavailable") from None
    if (isinstance(value, bool) or not isinstance(value, (int, float, np.integer, np.floating))
            or not 0 <= value <= 1):
        raise HTTPException(503, "Model probability unavailable")
    return float(value)


@router.post("/calibration/discrepancy")
def calibration_discrepancy(project: dict):
    """Cross-model divergence: rf_v1 vs stacking_v2 vs calibrated_v2.

    Compare models for a single flat project. Accept evaluation field names
    as well as comparison field names, with CO2 in tonnes per year (0–10,000).
    """
    from app.schemas import ProjectInput as EvaluationInput
    from app.validators import ProjectInput as PI

    if "project" in project or "projects" in project:
        raise HTTPException(422, "Expected one flat project for model comparison")

    # Preserve defaults only for omitted fields. Explicit null and bool are
    # not measurements. Reject them before any feature builder can see them.
    def measurement(field):
        raw = project[field]
        if isinstance(raw, bool):
            raise ValueError(field)
        value = float(raw)
        if not math.isfinite(value):
            raise ValueError(field)
        return value

    def project_value(field, alias, default):
        # The evaluation form uses the long names, the comparison form the
        # short ones. Never replace a supplied measurement with a default.
        if field not in project:
            return measurement(alias) if alias in project else default
        value = measurement(field)
        if alias in project and measurement(alias) != value:
            raise ValueError(field)
        return value

    try:
        carbon = project_value("co2_reduction", "co2_reduction_tons_per_year", 50)
        if carbon > PROJECT_CO2_MAX:
            raise ValueError("co2_reduction")
        p_in = PI(
            budget=project_value("budget", "budget_usd", 10000),
            co2_reduction=carbon,
            social_impact=project_value("social_impact", "social_impact_score", 5),
            duration_months=project_value("duration_months", "project_duration_months", 12),
        )
    except (TypeError, ValueError, OverflowError):
        raise HTTPException(422, "Invalid project measurements") from None
    cat = project.get("category", "Solar Energy")
    reg = project.get("region", project.get("country", "Europe"))
    if any(v is not None and not isinstance(v, str) for v in (cat, reg)):
        raise HTTPException(422, "Invalid category or region")
    if "country" in project:
        if project["country"] != reg:
            raise HTTPException(422, "Conflicting country and region")
        try:
            EvaluationInput.validate_country(reg)
        except ValueError:
            raise HTTPException(422, "Unsupported country") from None

    import app.main as m

    # Equal outputs can be genuine. Track reuse at the point it occurs rather
    # than inferring it from a zero spread or from rounded probabilities.
    copied_from = {}
    out = {"models": {}, "consensus": {}, "divergence": {}, "tree_uncertainty": {},
           "copied_from": copied_from}

    # rf_v1
    feats = m.make_features(p_in)
    pr1 = _comparison_probability(m.rf_model, feats)
    out["models"]["rf_v1"] = {"proba": round(pr1, 6), "weight": 0.2}

    # stacking_v2 (uncalibrated): unwrap base estimator if model is CalibratedClassifierCV
    pr2 = pr1
    ensemble = m.ensemble_model_v2
    if ensemble is None:
        copied_from["stacking_v2"] = "rf_v1"
    else:
        feats2 = m.make_features_v2(p_in, cat, reg)
        base_est = ensemble
        if hasattr(base_est, "calibrated_classifiers_"):
            inner = base_est.calibrated_classifiers_[0]
            base_est = getattr(inner, "estimator", getattr(inner, "base_estimator", base_est))
        pr2 = _comparison_probability(base_est, feats2)
    out["models"]["stacking_v2"] = {"proba": round(pr2, 6), "weight": 0.4}

    # calibrated_v2
    pr_cal = pr2
    cal_path = os.path.join(models_dir(), "ensemble_model_v2_cal.pkl")
    if ensemble is None:
        copied_from["calibrated_v2"] = "rf_v1"
    elif not os.path.exists(cal_path):
        copied_from["calibrated_v2"] = "stacking_v2"
    else:
        with open(cal_path, "rb") as f:
            cal_model = pickle.load(f)
        feats2 = m.make_features_v2(p_in, cat, reg)
        pr_cal = _comparison_probability(cal_model, feats2)
    out["models"]["calibrated_v2"] = {"proba": round(pr_cal, 6), "weight": 0.4,
                                      "near_deterministic": pr_cal in (0.0, 1.0)}

    # consensus (weighted)
    probs = [out["models"][k]["proba"] for k in ("rf_v1", "stacking_v2", "calibrated_v2")]
    weights = [out["models"][k]["weight"] for k in ("rf_v1", "stacking_v2", "calibrated_v2")]
    weighted = sum(p * w for p, w in zip(probs, weights)) / sum(weights)
    out["consensus"] = {"weighted_proba": round(weighted, 4), "method": "weighted_avg"}

    # divergence
    pmax = max(probs); pmin = min(probs)
    # The returned model values have six decimals. Remove binary subtraction
    # noise at exactly 7 and 15 percentage points before classifying them.
    spread = round(pmax - pmin, 6)
    names = list(out["models"].keys())
    pair = (names[probs.index(pmax)], names[probs.index(pmin)])
    out["divergence"] = {
        "max_spread": round(spread, 4),
        "std": round(float(np.std(probs)), 4),
        "max_pair": list(pair),
    }
    if copied_from:
        out["recommendation"] = "comparison_unavailable"
    elif spread > 0.15:
        out["recommendation"] = "high_disagreement"
    elif spread > 0.07:
        out["recommendation"] = "moderate_disagreement"
    else:
        out["recommendation"] = "consensus"

    # RF tree uncertainty (bonus)
    try:
        tree_features = feats.values if hasattr(feats, "values") else feats
        tree_preds = np.array([
            _comparison_probability(t, tree_features) for t in m.rf_model.estimators_
        ])
        out["tree_uncertainty"] = {
            "std": round(float(np.std(tree_preds)), 4),
            "ci_90": [round(float(np.percentile(tree_preds, 5)), 4),
                      round(float(np.percentile(tree_preds, 95)), 4)],
            "n_trees": int(len(m.rf_model.estimators_)),
        }
    except Exception:
        pass

    return out




# ============================================================================
# Brier / Reliability / Murphy decomposition  (added Sprint 7, thesis-grade)
# ============================================================================
from typing import List, Optional, Dict, Any
from pydantic import BaseModel, Field as _Field
from app.calibration_metrics import (
    brier_score as _brier,
    reliability_curve as _rel,
    expected_calibration_error as _ece,
    murphy_decomposition as _murphy,
)


class CalibrationDataset(BaseModel):
    probs:  List[float] = _Field(..., description="Predicted probabilities in [0,1]")
    labels: List[int]   = _Field(..., description="Binary outcomes 0/1")
    n_bins: int         = _Field(10, ge=2, le=50, description="Number of equal-width bins")


@router.post("/calibration/brier", tags=["calibration"])
def calibration_brier(data: CalibrationDataset) -> Dict[str, Any]:
    """Compute Brier score and Expected Calibration Error.

    Brier = mean((proba - actual)^2). Range [0,1], lower is better.
    ECE   = sum over bins of weight * |mean_pred - mean_obs|.
    """
    try:
        b = _brier(data.probs, data.labels)
        e = _ece(data.probs, data.labels, n_bins=data.n_bins)
    except ValueError as ex:
        raise HTTPException(status_code=422, detail=str(ex))
    return {
        "brier": round(b, 6),
        "ece":   e,
        "n_samples": len(data.probs),
        "n_bins": data.n_bins,
    }


@router.post("/calibration/reliability", tags=["calibration"])
def calibration_reliability(data: CalibrationDataset) -> Dict[str, Any]:
    """Reliability diagram + Murphy decomposition (Brier = Rel - Res + Unc)."""
    try:
        curve  = _rel(data.probs, data.labels, n_bins=data.n_bins)
        ece    = _ece(data.probs, data.labels, n_bins=data.n_bins)
        murphy = _murphy(data.probs, data.labels, n_bins=data.n_bins)
    except ValueError as ex:
        raise HTTPException(status_code=422, detail=str(ex))
    return {
        "n_samples": murphy["n_samples"],
        "n_bins":    data.n_bins,
        "base_rate": murphy["base_rate"],
        "brier":     murphy["brier"],
        "ece":       ece,
        "curve":     curve,
        "murphy":    {
            "reliability": murphy["reliability"],
            "resolution":  murphy["resolution"],
            "uncertainty": murphy["uncertainty"],
        },
    }
