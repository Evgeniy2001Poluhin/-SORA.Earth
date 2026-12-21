"""Descriptive model comparisons on a deterministic training sample."""
import io
import os
import pickle

import numpy as np
from fastapi import APIRouter, HTTPException, Response
from sklearn.metrics import accuracy_score, brier_score_loss, f1_score, log_loss, roc_auc_score

from app.api.calibration import _comparison_pair, _serving_forest, chart_predictions, training_sample
from app.api.evaluate import NO_STORE
from app.paths import data_dir, seed_dir

router = APIRouter(prefix="/model", tags=["ab-comparison"])

MAX_AB_COMPARISON_ROWS = 200
_STYLE = {
    "rf_v1": ("RF v1", "#195b92"),
    "stacking_v2": ("Base v2", "#ac5608"),
    "rf_v1_calibrated": ("Calibrated RF v1", "#007957"),
}


def _seed_calibrator(current):
    # The optional seed artifact cannot be paired with an activated run's scaler.
    if getattr(getattr(current, "source", None), "source", None) != "seed":
        return None
    try:
        try:
            stream = open(os.path.join(seed_dir(), "rf_model_cal.pkl"), "rb")
        except FileNotFoundError:
            return None
        with stream:
            model = pickle.load(stream)
        if not callable(getattr(model, "predict_proba", None)):
            raise ValueError
        return model
    except (AttributeError, LookupError, TypeError, ValueError, ArithmeticError, RuntimeError,
            ImportError, OSError, EOFError, pickle.UnpicklingError):
        raise HTTPException(503, "Model comparison unavailable", headers=NO_STORE) from None


def _comparison():
    import app.main as m
    from app.api.predict import _snapshot_threshold

    current = m.champion
    forest, scaler = _serving_forest(current)
    threshold = _snapshot_threshold(current)
    ensemble = m.ensemble_model_v2
    # Compare the pre-calibration predictor. This chart has no calibrated-v2 series.
    base = _comparison_pair(ensemble)[0] if hasattr(ensemble, "calibrated_classifiers_") else ensemble
    calibrated = _seed_calibrator(current)
    sample = training_sample(m, data_dir(), MAX_AB_COMPARISON_ROWS, scaler, use_v2=base is not None)
    predictions = chart_predictions(sample, {
        "rf_v1": (forest, sample.rf_inputs),
        "stacking_v2": (base, sample.v2_inputs),
        "rf_v1_calibrated": (calibrated, sample.rf_inputs),
    })

    y = sample.labels
    comparison = {}
    for name, probs in predictions.items():
        cutoff = .5 if name == "stacking_v2" else threshold
        preds = (probs >= cutoff).astype(int)
        comparison[name] = {
            "accuracy": round(float(accuracy_score(y, preds)), 4),
            "f1_score": round(float(f1_score(y, preds, zero_division=0)), 4),
            "auc_roc": round(float(roc_auc_score(y, probs)), 4),
            "brier_score": round(float(brier_score_loss(y, probs)), 4),
            "log_loss": round(float(log_loss(y, probs)), 4),
            "threshold": cutoff,
            "n_samples": len(y),
        }
    return sample, comparison, [key for key in _STYLE if key not in comparison]


@router.get("/ab-comparison")
def ab_comparison(response: Response):
    """Report a unique lead only at the displayed precision and only for this sample."""
    sample, models, missing = _comparison()
    response.headers.update(sample.headers(missing))
    highest = max(row["auc_roc"] for row in models.values())
    leaders = [key for key, row in models.items() if row["auc_roc"] == highest]
    return {
        "models": models,
        "unavailable_models": missing,
        "evaluation_scope": "training-sample",
        "synthetic_samples": sample.synthetic,
        "unclassified_samples": sample.unclassified,
        "winner": leaders[0] if len(models) > 1 and len(leaders) == 1 else None,
        "winner_basis": "training_sample_auc_roc",
    }


@router.get("/ab-comparison/plot")
def ab_comparison_plot():
    """Only real series are drawn. A GET never writes a plot to the dataset."""
    from matplotlib.figure import Figure

    sample, models, missing = _comparison()
    metrics = ["accuracy", "f1_score", "auc_roc"]
    fig = Figure(figsize=(11, 6), facecolor="#f7fafb")
    ax = fig.subplots()
    fig.text(.06, .93, "Model comparison", fontsize=18, weight="bold", color="#163447")
    fig.text(.06, .875, sample.caption(), fontsize=11, color="#395669")
    footer = "Training data only. Performance on new projects remains unverified."
    if missing:
        footer += "    Unavailable: " + ", ".join(_STYLE[key][0] for key in missing)
    fig.text(.06, .04, footer, fontsize=10, color="#475764")
    x = np.arange(len(metrics))
    width = min(.32, .78 / len(models))
    for i, (name, row) in enumerate(models.items()):
        label, color = _STYLE[name]
        values = [row[key] for key in metrics]
        centers = x + (i - (len(models) - 1) / 2) * width
        bars = ax.bar(centers, values, width * .92, label=label, color=color)
        ax.bar_label(bars, fmt="%.4f", padding=4, fontsize=9)

    ax.set_ylabel("Score", fontsize=11)
    ax.set_xticks(x, ["Accuracy", "F1 score", "ROC AUC"])
    ax.legend(loc="lower center", bbox_to_anchor=(.5, 1), frameon=False, ncol=len(models))
    ax.set_ylim(0, 1.1)
    ax.set_axisbelow(True)
    ax.spines[["top", "right"]].set_visible(False)
    ax.grid(True, color="#dce5eb", axis="y")
    fig.tight_layout(rect=(.02, .09, .98, .85))
    png = io.BytesIO()
    fig.savefig(png, format="png", dpi=150, bbox_inches="tight")
    return Response(png.getvalue(), media_type="image/png", headers={
        **sample.headers(missing),
        "Content-Disposition": 'attachment; filename="ab_comparison.png"',
    })
