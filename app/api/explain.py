"""SHAP explainability endpoints."""
from dataclasses import dataclass
import hashlib
import io
import math
import os
import tempfile
from typing import Optional

import numpy as np
import shap
from fastapi import APIRouter, Depends, Header, HTTPException, Response
from fastapi.responses import FileResponse, JSONResponse

from app.api.evaluate import MetricProject, NO_STORE, _require_project_model
from app.auth import UserInfo, optional_auth
from app.paths import data_dir
from app.validators import ProjectInput as LegacyProjectInput

router = APIRouter(tags=["explainability"])


@dataclass(frozen=True)
class _Explanation:
    names: list[str]
    values: np.ndarray
    effects: np.ndarray
    base: float
    probability: float
    threshold: float
    identity: str


def _numbers(values):
    array = np.asarray(values)
    if array.dtype.kind not in "iuf" or not np.isfinite(array).all():
        raise ValueError("Expected finite numeric values")
    return array.astype(float, copy=False)


def _class_one(raw, size):
    # Older TreeExplainer returns one matrix per class, newer releases put
    # the output axis last. Never flatten another sample into this project.
    if isinstance(raw, list):
        if len(raw) != 2 or any(np.shape(row) != (1, size) for row in raw):
            raise ValueError("Expected two class matrices")
        raw = raw[1]
    values = _numbers(raw)
    if values.shape == (1, size, 2):
        return values[0, :, 1]
    if values.shape in ((size,), (1, size), (1, size, 1)):
        return values.reshape(size)
    raise ValueError("Unexpected explanation dimensions")


def verified_explanation(project, *, prebuilt=False):
    """Explain one snapshot. The compact API requires a successful SHAP reload."""
    import app.main as m

    current = m.champion
    _require_project_model(current)
    if prebuilt:
        explainer = m.explainer_shap
        if explainer is None or explainer is not current.explainer:
            raise HTTPException(503, "Explanation unavailable for the current model", headers=NO_STORE)
    try:
        model = current.model
        if not np.array_equal(model.classes_, [0, 1]) or not 0 <= current.best_threshold <= 1:
            raise ValueError("Expected binary project classifier")
        inputs = LegacyProjectInput(
            budget=project.budget, co2_reduction=project.co2_reduction,
            social_impact=project.social_impact, duration_months=project.duration_months,
        )
        frame = m.make_features(inputs, feature_scaler=current.scaler)
        names = list(frame.columns)
        if names != list(m.FEATURE_COLS) or len(set(names)) != 9 or frame.shape != (1, 9):
            raise ValueError("Unexpected project features")
        values = _numbers(frame)[0]
        probabilities = _numbers(model.predict_proba(frame))
        if (probabilities.shape != (1, 2) or np.any((probabilities < 0) | (probabilities > 1))
                or not math.isclose(float(probabilities.sum()), 1, abs_tol=1e-7)):
            raise ValueError("Invalid class probabilities")
        probability = float(probabilities[0, 1])
        if not prebuilt:
            explainer = shap.TreeExplainer(model)
        effects = _class_one(explainer.shap_values(frame), len(names))
        if np.any(np.abs(effects) > 1 + 1e-7):
            raise ValueError("Invalid probability contribution")
        bases = _numbers(explainer.expected_value)
        if bases.shape not in ((), (1,), (2,)) or np.any((bases < 0) | (bases > 1)):
            raise ValueError("Invalid expected value")
        base = float(bases.reshape(-1)[-1])
        # Check before response rounding. A complete-looking explanation can
        # describe a different prediction even if every number is plausible.
        if not math.isclose(base + math.fsum(effects), probability, rel_tol=0, abs_tol=1e-7):
            raise ValueError("Contributions do not explain this probability")
        return _Explanation(names, values, effects, base, probability,
                            current.best_threshold, m.model_identity(model, current))
    except Exception:
        # Model and SHAP errors may contain the input vector.
        raise HTTPException(503, "Project explanation unavailable", headers=NO_STORE) from None


@router.post("/predict/explain")
def explain_prediction(project: MetricProject, response: Response):
    result = verified_explanation(project)
    response.headers.update(NO_STORE)
    proba = result.probability
    ranked = sorted(zip(result.names, result.values, result.effects, strict=True),
                    key=lambda row: abs(row[2]), reverse=True)
    strongest = abs(ranked[0][2])
    contribs = []
    for name, value, effect in ranked:
        fraction = abs(effect) / strongest if strongest else 0
        contribs.append({
            "feature": name,
            "value": round(float(value), 4),
            "shap_value": round(float(effect), 6),
            "direction": "positive" if effect > 0 else "negative",
            "impact": "high" if fraction >= 0.7 else "medium" if fraction >= 0.3 else "low",
        })

    return {
        "prediction": int(proba >= result.threshold),
        "model_identity": result.identity,
        "probability": round(proba * 100, 2),
        "base_value": round(result.base, 6),
        "explanation": contribs,
        "all_features": [
            {
                "name": c["feature"],
                "direction": c["direction"],
                "impact": c["impact"],
                "shap_value": c["shap_value"],
                "value": c["value"],
            } for c in contribs
        ],
        "top_factors": [f"{c['feature']} ({c['impact']}: {c['shap_value']:+.4f})" for c in contribs[:3]],
        "top_features": [c["feature"] for c in contribs[:3]],
        "verdict": "success" if proba >= result.threshold else "low_probability",
    }


WATERFALL_JSON = "application/vnd.sora.waterfall+json"


@router.post("/predict/explain/waterfall")
def explain_waterfall(project: MetricProject, caller: Optional[UserInfo] = Depends(optional_auth),
                      accept: Optional[str] = Header(default=None)):
    """PNG by default. The SPA explicitly requests the full-precision values behind it."""
    result = verified_explanation(project)
    if accept == WATERFALL_JSON:
        # Keep the nine effects, their model-space values and both endpoints
        # from a single validated inference. All are on the 0–1 output scale.
        return JSONResponse({
            "model_identity": result.identity,
            "base_value": result.base,
            "probability": result.probability,
            "features": [
                {"name": name, "value": float(value), "shap_value": float(effect)}
                for name, value, effect in zip(result.names, result.values, result.effects, strict=True)
            ],
        }, media_type=WATERFALL_JSON, headers={**NO_STORE, "Vary": "Accept"})

    from app.pyplot_lock import exclusive_pyplot

    # A signed-in caller neither reads nor populates the anonymous PNG cache.
    # The same project can have different scaled values, effects or base after
    # a reload or quarter boundary. Key by the actual inputs to the plot.
    out = None
    if not isinstance(caller, UserInfo):
        plot = (result.identity, result.names, result.values.tolist(),
                result.effects.tolist(), result.base)
        key = hashlib.sha256(repr(plot).encode()).hexdigest()
        directory = os.path.join(data_dir(), "explanations")
        out = os.path.join(directory, f"wf_{key}.png")
        if os.path.isfile(out):
            return FileResponse(out, media_type="image/png", filename="shap_waterfall.png", headers=NO_STORE)

    buf = io.BytesIO()
    try:
        row = shap.Explanation(values=result.effects, base_values=result.base,
                               data=result.values, feature_names=result.names)
        with exclusive_pyplot() as plt:
            shap.plots.waterfall(row, show=False)
            plt.tight_layout()
            plt.savefig(buf, format="png", dpi=150, bbox_inches="tight")
    except Exception:
        raise HTTPException(503, "Explanation chart unavailable", headers=NO_STORE) from None

    if out is not None:
        os.makedirs(directory, exist_ok=True)
        # Readers must never see a partially rendered anonymous file.
        with tempfile.NamedTemporaryFile(dir=directory, delete=False) as tmp:
            try:
                tmp.write(buf.getbuffer())
                tmp.flush()
                os.replace(tmp.name, out)
            finally:
                if os.path.exists(tmp.name):
                    os.unlink(tmp.name)
    return Response(buf.getvalue(), media_type="image/png", headers={
        "Content-Disposition": 'attachment; filename="shap_waterfall.png"', **NO_STORE})


@router.get("/explain/beeswarm")
def beeswarm_plot():
    """Beeswarm plot from training data SHAP values."""
    import app.main as m
    import pandas as pd
    from app.pyplot_lock import exclusive_pyplot

    csv_path = os.path.join(data_dir(), "projects.csv")
    if not os.path.exists(csv_path):
        raise HTTPException(404, "Training data not found")

    df = pd.read_csv(csv_path)
    if len(df) > 200:
        df = df.sample(200, random_state=42)

    from app.validators import ProjectInput as PI
    from app.scales import social_impact_from_training
    feats_list = []
    for _, row in df.iterrows():
        try:
            # Training rows are on model scale (0-100); convert to API scale (0-10) for validator
            p = PI(budget=row.get("budget", 10000), co2_reduction=row.get("co2_reduction", 50),
                   social_impact=social_impact_from_training(row.get("social_impact", 50)), duration_months=row.get("duration_months", 12))
            feats_list.append(m.make_features(p))
        except Exception:
            continue

    if not feats_list:
        raise HTTPException(500, "No valid samples")

    X = pd.concat(feats_list, ignore_index=True)
    explainer = shap.TreeExplainer(m.rf_model)
    explanation = explainer(X)

    if hasattr(explanation, "values") and explanation.values.ndim == 3:
        explanation = shap.Explanation(
            values=explanation.values[:, :, 1],
            base_values=explanation.base_values[:, 1] if explanation.base_values.ndim > 1 else explanation.base_values,
            data=explanation.data, feature_names=list(X.columns),
        )

    out = os.path.join(data_dir(), "shap_beeswarm.png")
    with exclusive_pyplot() as plt:
        shap.plots.beeswarm(explanation, show=False, max_display=len(X.columns))
        plt.tight_layout(); plt.savefig(out, dpi=150, bbox_inches="tight")
    return FileResponse(out, media_type="image/png", filename="shap_beeswarm.png")
