"""Calibration & uncertainty endpoints for thesis."""
import io
from decimal import Decimal
from pickle import UnpicklingError
from typing import Annotated

from fastapi import Response
import os, pickle, json
import numpy as np
import pandas as pd
from fastapi import APIRouter, HTTPException
from dataclasses import dataclass
from pydantic import BeforeValidator

from app.api.evaluate import NO_STORE
from app.paths import data_dir, models_dir
from app.schemas import PROJECT_CO2_MAX, UncertaintyOk
from app.validators import binary_probabilities, binary_probability, normalize_flat_project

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


@dataclass(frozen=True)
class TrainingSample:
    labels: np.ndarray
    rf_inputs: pd.DataFrame
    v2_inputs: pd.DataFrame | None
    synthetic: int
    unclassified: int

    def headers(self, missing):
        headers = {
            **NO_STORE,
            "X-Evaluation-Scope": "training-sample",
            "X-Samples": str(len(self.labels)),
            "X-Synthetic-Samples": str(self.synthetic),
            "X-Unclassified-Samples": str(self.unclassified),
        }
        if missing:
            headers["X-Unavailable-Models"] = ", ".join(missing)
        return headers

    def caption(self):
        return (f"Training sample  /  {len(self.labels)} rows  /  {self.synthetic} marked synthetic"
                f"  /  {self.unclassified} unclassified sources")


def training_sample(runtime, root, limit, scaler, *, use_v2):
    """Build both model inputs from exactly the same labelled training rows."""
    from app.scales import social_impact_from_training
    from app.validators import ProjectInput

    try:
        # Keep labels as text so a fractional input cannot be truncated to a class.
        df = pd.read_csv(os.path.join(root, "projects.csv"), dtype={"success": str, "is_successful": str})
    except FileNotFoundError:
        raise HTTPException(404, "Training data not found", headers=NO_STORE) from None
    except (OSError, ValueError):
        raise HTTPException(503, "Training data unavailable", headers=NO_STORE) from None

    if len(df) > limit:
        df = df.sample(limit, random_state=42)

    try:
        # make_features_v2 otherwise silently returns RF features.
        if use_v2 and getattr(runtime, "scaler_v2", None) is None:
            raise ValueError

        columns = [key for key in ("success", "is_successful") if key in df]
        if len(df) < 20 or not columns:
            raise ValueError
        labels = []
        for values in df[columns].itertuples(index=False, name=None):
            outcomes = {Decimal(str(value)) for value in values}
            if len(outcomes) != 1 or not outcomes <= {0, 1}:
                raise ValueError
            labels.append(int(outcomes.pop()))
        if set(labels) != {0, 1}:
            raise ValueError
        if not all(df[key].dtype.kind in "iuf" and np.isfinite(df[key]).all() for key in _MEASUREMENTS):
            raise ValueError

        sources = df.get("source", pd.Series("", index=df.index)).fillna("").astype(str).str.strip().str.lower()
        synthetic = int((sources == "synthetic").sum())
        unclassified = int((~sources.isin(["synthetic", "worldbank"])).sum())

        def frame(features):
            return features if isinstance(features, pd.DataFrame) else pd.DataFrame(np.atleast_2d(features))

        first, second = [], []
        for _, row in df.iterrows():
            project = ProjectInput(
                budget=row["budget"], co2_reduction=row["co2_reduction"],
                social_impact=social_impact_from_training(row["social_impact"]),
                duration_months=row["duration_months"],
            )
            first.append(frame(_diagnostic_features(runtime.make_features, project, feature_scaler=scaler)))
            if use_v2:
                category, region = row["category"], row["region"]
                if not all(isinstance(v, str) and v.strip() for v in (category, region)):
                    raise ValueError
                second.append(frame(_diagnostic_features(runtime.make_features_v2, project, category, region)))

        def batch(rows):
            if any(not entry.columns.equals(rows[0].columns) for entry in rows):
                raise ValueError
            return pd.concat(rows, ignore_index=True)

        return TrainingSample(np.array(labels), batch(first), batch(second) if use_v2 else None,
                              synthetic, unclassified)
    except (AttributeError, LookupError, TypeError, ValueError, ArithmeticError, RuntimeError):
        raise HTTPException(503, "Training sample unavailable", headers=NO_STORE) from None


def chart_predictions(sample, models):
    """Missing models have no series. Equal scores from distinct models are valid."""
    predictions = {}
    seen = set()
    for name, (model, features) in models.items():
        if model is None:
            continue
        if id(model) in seen or features is None:
            raise HTTPException(503, "Model comparison unavailable", headers=NO_STORE)
        seen.add(id(model))
        try:
            predictions[name] = np.asarray(binary_probabilities(model, features, expected_rows=len(sample.labels)))
        except ValueError:
            raise HTTPException(503, "Model comparison unavailable", headers=NO_STORE) from None
    return predictions


@router.get("/model/reliability-diagram")
def reliability_diagram():
    """Visualize the training sample only. No holdout or independent outcomes."""
    import app.main as m
    from matplotlib.figure import Figure
    from matplotlib.ticker import MaxNLocator
    from sklearn.calibration import calibration_curve
    from sklearn.metrics import brier_score_loss, log_loss, roc_auc_score

    forest, scaler = _serving_forest(m.champion)
    base, calibrated = _comparison_pair(m.ensemble_model_v2)
    sample = training_sample(m, data_dir(), MAX_RELIABILITY_ROWS, scaler, use_v2=base is not None)
    y = sample.labels
    series = {
        "rf_v1": (forest, sample.rf_inputs),
        "stacking_v2": (base, sample.v2_inputs),
        "calibrated_v2": (calibrated, sample.v2_inputs),
    }
    predictions = chart_predictions(sample, series)
    styles = {
        "rf_v1": ("RF v1", "#195b92", "o"),
        "stacking_v2": ("Base v2", "#ac5608", "s"),
        "calibrated_v2": ("Calibrated v2", "#007957", "^"),
    }
    missing = [key for key in series if key not in predictions]
    # A bare Figure, never registered with pyplot (see app/pyplot_lock.py).
    fig = Figure(figsize=(13, 6), facecolor="#f7fafb")
    left, right = fig.subplots(1, 2)
    fig.text(.055, .93, "Model reliability", fontsize=18, weight="bold", color="#163447")
    fig.text(.055, .875, sample.caption(), fontsize=11, color="#395669")
    footer = "Training data only. These curves do not establish accuracy on new projects."
    if missing:
        footer += "    Unavailable: " + ", ".join(styles[key][0] for key in missing)
    fig.text(.055, .04, footer, fontsize=10, color="#475764")
    metrics = {}
    for key, probs in predictions.items():
        name, color, marker = styles[key]
        observed, predicted = calibration_curve(y, probs, n_bins=8, strategy="uniform")
        left.plot(predicted, observed, marker=marker, label=name, color=color, linewidth=2)
        right.hist(probs, bins=20, range=(0, 1), histtype="step", label=name, color=color, linewidth=2)
        metrics[key] = {
            "brier_score": round(float(brier_score_loss(y, probs)), 4),
            "log_loss": round(float(log_loss(y, probs)), 4),
            "auc_roc": round(float(roc_auc_score(y, probs)), 4),
        }

    left.plot([0, 1], [0, 1], "--", color="#667a88", linewidth=1.2, label="Perfect calibration")
    left.set(xlabel="Mean predicted probability", ylabel="Observed fraction of positive labels",
             xlim=(-.02, 1.02), ylim=(-.02, 1.02))
    right.yaxis.set_major_locator(MaxNLocator(integer=True))
    right.set(xlabel="Predicted probability", ylabel="Rows per bin", xlim=(-.02, 1.02))
    for axis, title in ((left, "Observed vs. predicted"), (right, "Prediction distribution")):
        axis.set_title(title, fontsize=12, loc="left", fontweight="bold", pad=12)
        axis.set_axisbelow(True)
        axis.grid(True, color="#dce5eb", linewidth=.7)
        axis.spines[["top", "right"]].set_visible(False)
        axis.legend(frameon=False, loc="best")
    fig.tight_layout(rect=(.02, .08, .98, .83), w_pad=3)
    png = io.BytesIO()
    fig.savefig(png, format="png", dpi=150, bbox_inches="tight")
    return Response(png.getvalue(), media_type="image/png", headers={
        **sample.headers(missing),
        "Content-Disposition": 'attachment; filename="reliability_diagram.png"',
        "X-Metrics": json.dumps(metrics, allow_nan=False),
    })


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
    binary_outcome,
    brier_score as _brier,
    reliability_curve as _rel,
    expected_calibration_error as _ece,
    murphy_decomposition as _murphy,
)


class CalibrationDataset(BaseModel):
    probs: List[Annotated[float, _Field(strict=True, ge=0, le=1)]] = _Field(
        ..., description="Predicted probabilities in [0,1]"
    )
    labels: List[Annotated[int, BeforeValidator(binary_outcome)]] = _Field(
        ..., description="Binary outcomes 0/1"
    )
    n_bins: int = _Field(10, strict=True, ge=2, le=50, description="Number of equal-width bins")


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
    """Reliability diagram and binned Murphy terms alongside the unbinned Brier score."""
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
