"""Calibration & uncertainty endpoints for thesis."""
import io
from pickle import UnpicklingError
from typing import Annotated

from fastapi import Response
import os, pickle, json
import numpy as np
import pandas as pd
from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse
from pydantic import BeforeValidator

from app.api.evaluate import NO_STORE
from app.paths import data_dir, models_dir
from app.schemas import PROJECT_CO2_MAX, UncertaintyOk
from app.validators import binary_probability, normalize_flat_project

router = APIRouter(tags=["calibration"])

# Maximum rows to evaluate (performance bound: each endpoint <15s)
MAX_RELIABILITY_ROWS = 200


_MEASUREMENTS = ("budget", "co2_reduction", "social_impact", "duration_months")


def _flat_project(value: object) -> dict:
    # Preserve the older partial-input API without inventing an entire project.
    try:
        fields = normalize_flat_project(value)
    except ValueError as exc:
        raise HTTPException(422, str(exc), headers=NO_STORE) from None
    if not any(k in fields for k in _MEASUREMENTS) or "scenarios" in fields or "delta_budget" in fields:
        raise HTTPException(422, "Expected measurements for one project", headers=NO_STORE)
    return fields


def _diagnostic_headers(response, project):
    response.headers.update(NO_STORE)
    missing = [key for key in _MEASUREMENTS if key not in project]
    if missing:
        response.headers["X-SORA-Defaulted-Fields"] = ", ".join(missing)


FlatProject = Annotated[dict, BeforeValidator(_flat_project)]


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


def _serving_forest(current):
    # A None feature_scaler makes make_features use the mutable global.
    # Neither a missing model nor a missing transform is a usable snapshot.
    if getattr(current, "model", None) is None or getattr(current, "scaler", None) is None:
        raise HTTPException(503, "Forest unavailable", headers=NO_STORE)
    return current.model, current.scaler


def _diagnostic_features(build, *args, **kwargs):
    """Preserve DataFrame column names, rejecting empty, nonfinite or multi-row inputs."""
    try:
        features = build(*args, **kwargs)
        values = np.asarray(features)
        if (values.ndim not in (1, 2) or (values.ndim == 2 and values.shape[0] != 1)
                or not values.size or values.dtype.kind not in "iuf" or not np.isfinite(values).all()):
            raise ValueError
        return features
    except (AttributeError, LookupError, TypeError, ValueError, ArithmeticError, RuntimeError, OSError):
        raise HTTPException(503, "Diagnostic inputs unavailable", headers=NO_STORE) from None


def _comparison_pair(ensemble):
    """The loaded calibrated model and its own prefit base belong to the same run."""
    if ensemble is None:
        return None, None
    try:
        if hasattr(ensemble, "calibrated_classifiers_"):
            # A different fold cannot stand in for the whole ensemble. Never
            # use the wrapper as its own base if a library layout changes.
            (fitted,) = ensemble.calibrated_classifiers_
            base = getattr(fitted, "estimator", None)
            if base is None:
                base = getattr(fitted, "base_estimator", None)
            if base is ensemble or not callable(getattr(base, "predict_proba", None)):
                raise ValueError
            return base, ensemble

        # Older installations may supply a bare predictor and a separate
        # calibrated artifact. Missing and unreadable are different states.
        path = os.path.join(models_dir(), "ensemble_model_v2_cal.pkl")
        if not os.path.exists(path):
            return ensemble, None
        with open(path, "rb") as stream:
            calibrated = pickle.load(stream)
        if not callable(getattr(calibrated, "predict_proba", None)):
            raise ValueError
        return ensemble, calibrated
    except (AttributeError, LookupError, TypeError, ValueError, ArithmeticError, RuntimeError,
            ImportError, OSError, EOFError, UnpicklingError):
        raise HTTPException(503, "Model comparison unavailable", headers=NO_STORE) from None


@router.post("/predict/uncertainty", response_model=UncertaintyOk)
def predict_with_uncertainty(project: FlatProject, response: Response):
    """RF tree-variance uncertainty for one prediction.

    Capture one loaded model and its scaler for the prediction, tree votes
    and reported identity.
    """
    import app.main as m
    from app.schemas import ProjectInput as Project
    from app.validators import ProjectInput as PI

    _diagnostic_headers(response, project)
    # Even ValidationError.errors(include_input=False) can carry a rejected
    # value in the text of a custom country or numeric range validator.
    try:
        p = Project(**project)
        legacy = PI(budget=p.budget, co2_reduction=p.co2_reduction,
                    social_impact=p.social_impact, duration_months=p.duration_months)
    except (ValueError, OverflowError):
        raise HTTPException(422, "Invalid project for tree vote", headers=NO_STORE) from None

    current = m.champion
    model, scaler = _serving_forest(current)
    trees = getattr(model, "estimators_", None)
    if trees is None or len(trees) == 0:
        raise HTTPException(503, "Tree votes unavailable", headers=NO_STORE)

    feats = _diagnostic_features(m.make_features, legacy, feature_scaler=scaler)
    base_proba = _model_probability(model, feats)
    values = feats.values if hasattr(feats, "values") else feats
    tree_preds = np.array([_model_probability(tree, values) for tree in trees])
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


def _model_probability(model, features) -> float:
    try:
        return binary_probability(model, features)
    except ValueError:
        raise HTTPException(503, "Model probability unavailable", headers=NO_STORE) from None


@router.post("/calibration/discrepancy")
def calibration_discrepancy(project: FlatProject, response: Response):
    """Cross-model divergence: rf_v1 vs stacking_v2 vs calibrated_v2.

    Compare models for a single flat project. Accept evaluation field names
    as well as comparison field names, with CO2 in tonnes per year (0–10,000).
    """
    from app.schemas import ProjectInput as EvaluationInput
    from app.validators import ProjectInput as PI

    _diagnostic_headers(response, project)
    try:
        carbon = float(project.get("co2_reduction", 50))
        if carbon > PROJECT_CO2_MAX:
            raise ValueError("co2_reduction")
        p_in = PI(
            budget=float(project.get("budget", 10000)),
            co2_reduction=carbon,
            social_impact=float(project.get("social_impact", 5)),
            duration_months=float(project.get("duration_months", 12)),
        )
    except (TypeError, ValueError, OverflowError):
        raise HTTPException(422, "Invalid project measurements", headers=NO_STORE) from None
    cat = project.get("category", "Solar Energy")
    reg = project.get("region", "Europe")
    if any(v is not None and not isinstance(v, str) for v in (cat, reg)):
        raise HTTPException(422, "Invalid category or region", headers=NO_STORE)
    if "country" in project:
        try:
            EvaluationInput.validate_country(reg)
        except ValueError:
            raise HTTPException(422, "Unsupported country", headers=NO_STORE) from None

    import app.main as m

    # Equal outputs can be genuine. Track reuse at the point it occurs rather
    # than inferring it from a zero spread or from rounded probabilities.
    copied_from = {}
    out = {"models": {}, "consensus": {}, "divergence": {}, "tree_uncertainty": {},
           "copied_from": copied_from}

    # Use one snapshot even if a reload lands while the ensembles run.
    forest, scaler = _serving_forest(m.champion)
    base, calibrated = _comparison_pair(m.ensemble_model_v2)
    feats = _diagnostic_features(m.make_features, p_in, feature_scaler=scaler)
    pr1 = _model_probability(forest, feats)
    out["models"]["rf_v1"] = {"proba": round(pr1, 6), "weight": 0.2}

    if base is None:
        pr2 = pr_cal = pr1
        copied_from.update(stacking_v2="rf_v1", calibrated_v2="rf_v1")
    else:
        feats2 = _diagnostic_features(m.make_features_v2, p_in, cat, reg)
        pr2 = _model_probability(base, feats2)
        if calibrated is None:
            pr_cal = pr2
            copied_from["calibrated_v2"] = "stacking_v2"
        else:
            pr_cal = _model_probability(calibrated, feats2)
    out["models"]["stacking_v2"] = {"proba": round(pr2, 6), "weight": 0.4}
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
            _model_probability(t, tree_features) for t in forest.estimators_
        ])
        out["tree_uncertainty"] = {
            "std": round(float(np.std(tree_preds)), 4),
            "ci_90": [round(float(np.percentile(tree_preds, 5)), 4),
                      round(float(np.percentile(tree_preds, 95)), 4)],
            "n_trees": len(tree_preds),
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
