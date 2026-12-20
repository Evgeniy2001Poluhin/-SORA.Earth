"""Copied estimates cannot establish agreement between model runs."""
import sys
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import app
from app.api import calibration


@pytest.mark.parametrize("base, calibrated, expected, copies", [
    (None, None, "comparison_unavailable", {"stacking_v2": "rf_v1", "calibrated_v2": "rf_v1"}),
    (None, .61, "comparison_unavailable", {"stacking_v2": "rf_v1", "calibrated_v2": "rf_v1"}),
    (.6, None, "comparison_unavailable", {"calibrated_v2": "stacking_v2"}),
    (.6, .6, "consensus", {}),
    (.6, .71, "moderate_disagreement", {}),
    (.6, .83, "high_disagreement", {}),
])
def test_estimate_origins(monkeypatch, tmp_path, base, calibrated, expected, copies):
    def model(proba):
        return SimpleNamespace(predict_proba=lambda _x: [[1 - proba, proba]])

    runtime = SimpleNamespace(
        rf_model=model(.6),
        ensemble_model_v2=None if base is None else model(base),
        make_features=lambda _p: [1],
        make_features_v2=lambda *_args: [2],
    )
    monkeypatch.setitem(sys.modules, "app.main", runtime)
    monkeypatch.setattr(app, "main", runtime, raising=False)
    monkeypatch.setattr(calibration, "models_dir", lambda: str(tmp_path))
    if calibrated is not None:
        (tmp_path / "ensemble_model_v2_cal.pkl").touch()
        monkeypatch.setattr(calibration, "pickle", SimpleNamespace(load=lambda _f: model(calibrated)))

    api = FastAPI()
    api.include_router(calibration.router)
    with TestClient(api) as client:
        response = client.post("/calibration/discrepancy", json={
            "budget": 100000, "co2_reduction": 250, "social_impact": 7, "duration_months": 24,
        })
    assert response.status_code == 200
    data = response.json()
    assert data["recommendation"] == expected
    assert data["copied_from"] == copies
    for target, source in copies.items():
        assert data["models"][target]["proba"] == data["models"][source]["proba"]
    assert data["tree_uncertainty"] == {}
    if not copies:
        assert data["consensus"]["weighted_proba"] == pytest.approx(.6 * .6 + calibrated * .4)
