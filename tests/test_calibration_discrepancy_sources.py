"""Copied estimates cannot establish agreement between model runs."""
import sys
from contextlib import contextmanager
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import app
from app.api import calibration


@contextmanager
def _model_runtime(runtime, tmp_path):
    # Restore app.main before the suite clears the real FastAPI overrides.
    with pytest.MonkeyPatch.context() as patch:
        patch.setitem(sys.modules, "app.main", runtime)
        patch.setattr(app, "main", runtime, raising=False)
        patch.setattr(calibration, "models_dir", lambda: str(tmp_path))
        yield patch


@pytest.mark.parametrize("base, calibrated, expected, copies", [
    (None, None, "comparison_unavailable", {"stacking_v2": "rf_v1", "calibrated_v2": "rf_v1"}),
    (None, .61, "comparison_unavailable", {"stacking_v2": "rf_v1", "calibrated_v2": "rf_v1"}),
    (.6, None, "comparison_unavailable", {"calibrated_v2": "stacking_v2"}),
    (.6, .6, "consensus", {}),
    (.6, .71, "moderate_disagreement", {}),
    (.6, .83, "high_disagreement", {}),
])
def test_estimate_origins(tmp_path, base, calibrated, expected, copies):
    def model(proba):
        return SimpleNamespace(predict_proba=lambda _x: [[1 - proba, proba]])

    runtime = SimpleNamespace(
        rf_model=model(.6),
        ensemble_model_v2=None if base is None else model(base),
        make_features=lambda _p: [1],
        make_features_v2=lambda *_args: [2],
    )
    api = FastAPI()
    api.include_router(calibration.router)
    with _model_runtime(runtime, tmp_path) as patch, TestClient(api) as client:
        if calibrated is not None:
            (tmp_path / "ensemble_model_v2_cal.pkl").touch()
            patch.setattr(calibration, "pickle", SimpleNamespace(load=lambda _f: model(calibrated)))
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


@pytest.fixture
def discrepancy_request(tmp_path):
    captured = []
    runtime = SimpleNamespace(
        rf_model=SimpleNamespace(predict_proba=lambda _x: [[.4, .6]]),
        ensemble_model_v2=None,
        make_features=lambda row: captured.append(row) or [1],
    )
    api = FastAPI()
    api.include_router(calibration.router)
    with _model_runtime(runtime, tmp_path), TestClient(api, raise_server_exceptions=False) as client:
        yield lambda body: client.post("/calibration/discrepancy", json=body), captured


@pytest.mark.parametrize("body", [
    {"budget": None}, {"budget": True}, {"budget": 10**400}, {"budget": -1},
    {"co2_reduction": "inf"}, {"co2_reduction": []}, {"social_impact": "NaN"},
    {"social_impact_score": "private-detail"}, {"social_impact": False},
    {"duration_months": 0}, {"duration_months": "private-detail"},
    {"duration_months": 601}, {"category": []}, {"region": {}},
    {"social_impact": 7, "social_impact_score": 8}, {"social_impact_score": 70},
])
def test_bad_inputs_stop_before_any_inference(discrepancy_request, body):
    post, captured = discrepancy_request
    response = post(body)
    assert response.status_code == 422, response.status_code
    assert "private-detail" not in response.text
    assert captured == []


@pytest.mark.parametrize("body, expected", [
    ({"social_impact": 7, "social_impact_score": "7"}, 7),
    ({"social_impact_score": "7"}, 7), ({"social_impact": 0}, 0), ({}, 5),
])
def test_valid_alias_zero_and_omitted_social_scale(discrepancy_request, body, expected):
    post, captured = discrepancy_request
    response = post({"budget": "1000.5", "co2_reduction": 0, "duration_months": 24, **body})
    assert response.status_code == 200
    assert len(captured) == 1
    row = captured[0]
    assert (row.budget, row.co2_reduction, row.social_impact, row.duration_months) == (1000.5, 0, expected, 24)
