"""Diagnostic endpoints fail closed when feature construction or calibration breaks."""
import sys
from contextlib import contextmanager
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import app
from app.api import calibration


PROJECT = {
    "budget": 100_000,
    "co2_reduction": 250,
    "social_impact": 7,
    "duration_months": 24,
    "category": "Solar Energy",
    "region": "Europe",
}


class Forest:
    estimators_ = [SimpleNamespace(predict_proba=lambda _x: [[0.4, 0.6]])]

    def predict_proba(self, _x):
        return [[0.4, 0.6]]


@contextmanager
def _client(monkeypatch, tmp_path, *, ensemble=None, make_features=None, make_features_v2=None):
    runtime = SimpleNamespace(
        champion=SimpleNamespace(model=Forest(), scaler=object()),
        rf_model=Forest(),
        model_identity=lambda *_: "test:model",
        ensemble_model_v2=ensemble,
        make_features=make_features or (lambda *_a, **_kw: [[1]]),
        make_features_v2=make_features_v2 or (lambda *_a: [[2]]),
    )
    api = FastAPI()
    api.include_router(calibration.router, prefix="/api/v1")
    with monkeypatch.context() as patch:
        patch.setitem(sys.modules, "app.main", runtime)
        patch.setattr(app, "main", runtime, raising=False)
        patch.setattr(calibration, "models_dir", lambda: str(tmp_path))
        with TestClient(api, raise_server_exceptions=False) as client:
            yield client


def _assert_private_503(response):
    assert response.status_code == 503
    assert response.headers["cache-control"] == "private, no-store"
    assert not any(key in response.text.lower() for key in ("traceback", "exception", "estimator", "stack"))
    assert set(response.json()) == {"detail"}
    assert "100000" not in response.text and "0.4" not in response.text
    assert "sensitive" not in response.text and "private path" not in response.text


@pytest.mark.parametrize("path", ["/api/v1/predict/uncertainty", "/api/v1/calibration/discrepancy"])
def test_make_features_failure_returns_private_no_store_503(monkeypatch, tmp_path, path):
    def fail(*_args, **_kwargs):
        raise RuntimeError("sensitive transform diagnostic")

    with _client(monkeypatch, tmp_path, make_features=fail) as client:
        _assert_private_503(client.post(path, json=PROJECT))


def test_ensemble_v2_transform_failure_returns_private_no_store_503(monkeypatch, tmp_path):
    ensemble = SimpleNamespace(predict_proba=lambda _x: [[0.3, 0.7]])

    def fail(*_args):
        raise RuntimeError("sensitive v2 transform diagnostic")

    with _client(monkeypatch, tmp_path, ensemble=ensemble, make_features_v2=fail) as client:
        _assert_private_503(client.post("/api/v1/calibration/discrepancy", json=PROJECT))


@pytest.mark.parametrize("bad_ensemble", [
    SimpleNamespace(calibrated_classifiers_=[]),
    SimpleNamespace(calibrated_classifiers_=[SimpleNamespace()], predict_proba=Forest().predict_proba),
    SimpleNamespace(calibrated_classifiers_=[SimpleNamespace(estimator=Forest())] * 2),
    SimpleNamespace(calibrated_classifiers_=[SimpleNamespace(estimator=object())]),
])
def test_broken_calibrated_classifier_returns_private_no_store_503(monkeypatch, tmp_path, bad_ensemble):
    with _client(monkeypatch, tmp_path, ensemble=bad_ensemble) as client:
        _assert_private_503(client.post("/api/v1/calibration/discrepancy", json=PROJECT))


def test_missing_calibrated_output_returns_private_no_store_503(monkeypatch, tmp_path):
    ensemble = SimpleNamespace(predict_proba=lambda _x: [[0.3, 0.7]])
    (tmp_path / "ensemble_model_v2_cal.pkl").touch()
    def missing(_file):
        raise FileNotFoundError("private path")

    monkeypatch.setattr(calibration, "pickle", SimpleNamespace(load=missing))
    with _client(monkeypatch, tmp_path, ensemble=ensemble) as client:
        _assert_private_503(client.post("/api/v1/calibration/discrepancy", json=PROJECT))


def test_positive_control_uncertainty(monkeypatch, tmp_path):
    with _client(monkeypatch, tmp_path) as client:
        response = client.post("/api/v1/predict/uncertainty", json=PROJECT)
    assert response.status_code == 200
    assert response.json()["uncertainty"]["n_trees"] == 1


@pytest.mark.parametrize("route", ["predict/uncertainty", "calibration/discrepancy"])
@pytest.mark.parametrize("bad", [None, [], [[float("nan")]], [[1], [2]], [["1"]]])
def test_invalid_transformed_values_do_not_reach_forest(monkeypatch, tmp_path, route, bad):
    monkeypatch.setattr(Forest, "predict_proba", lambda *_: pytest.fail("invalid inputs reached inference"))
    with _client(monkeypatch, tmp_path, make_features=lambda *a, **k: bad) as client:
        _assert_private_503(client.post("/api/v1/" + route, json=PROJECT))


@pytest.mark.parametrize("attribute", ["estimator", "base_estimator"])
def test_wrapped_model_reuses_its_own_calibration_and_input(monkeypatch, tmp_path, attribute):
    seen = []

    def classifier(p):
        return SimpleNamespace(predict_proba=lambda row: seen.append(row) or [[1 - p, p]])

    loaded = classifier(.75)
    loaded.calibrated_classifiers_ = [SimpleNamespace(**{attribute: classifier(.625)})]
    (tmp_path / "ensemble_model_v2_cal.pkl").touch()
    monkeypatch.setattr(calibration, "pickle", SimpleNamespace(load=lambda _f: pytest.fail("read changed file")))
    with _client(monkeypatch, tmp_path, ensemble=loaded) as client:
        response = client.post("/api/v1/calibration/discrepancy", json=PROJECT)
    assert response.status_code == 200
    data = response.json()
    assert data["models"]["stacking_v2"]["proba"] == .625
    assert data["models"]["calibrated_v2"]["proba"] == .75
    assert data["copied_from"] == {}
    assert len(seen) == 2 and seen[0] is seen[1]


def test_both_versions_are_captured_before_feature_construction(monkeypatch, tmp_path):
    def replace_ensemble(*_a, **_kw):
        app.main.ensemble_model_v2 = None
        return [[1]]

    with _client(monkeypatch, tmp_path, make_features=replace_ensemble, ensemble=Forest()) as client:
        response = client.post("/api/v1/calibration/discrepancy", json=PROJECT)
    assert response.status_code == 200
    assert response.json()["copied_from"] == {"calibrated_v2": "stacking_v2"}
