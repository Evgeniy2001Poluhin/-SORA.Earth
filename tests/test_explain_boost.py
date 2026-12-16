"""Tests for app/api/explain.py"""
import pytest
from fastapi.testclient import TestClient
from app.main import app

client = TestClient(app)

PROJECT = {
    "name": "Explain Test", "budget": 250000, "co2_reduction": 90,
    "social_impact": 8, "duration_months": 15, "region": "Sweden",
}

def test_shap_endpoint():
    r = client.post("/api/v1/shap", json=PROJECT)
    assert r.status_code == 200, r.text
    assert isinstance(r.json(), dict)

def test_predict_explain():
    r = client.post("/api/v1/predict/explain", json=PROJECT)
    assert r.status_code == 200, r.text
    assert isinstance(r.json(), dict)

@pytest.mark.parametrize("path", ["/api/v1/predict/explain", "/api/v1/predict/explain/waterfall"])
def test_shap_does_not_require_a_category(path):
    r = client.post(path, json={**PROJECT, "category": None})
    assert r.status_code == 200, r.text


def test_explanation_keeps_the_model_and_scaler_captured_before_reload(monkeypatch):
    from app import main

    baseline = client.post("/api/v1/evaluate", json=PROJECT)
    assert baseline.status_code == 200, baseline.text
    assessed = baseline.json()
    model_identity = assessed["model_identity"]
    assert model_identity != "unknown"

    captured = main.champion
    original = main.make_features
    scalers = []

    def change_model_after_features(*args, **kwargs):
        scalers.append(kwargs.get("feature_scaler"))
        features = original(*args, **kwargs)
        # A reload after feature extraction must not replace the forest used
        # for SHAP or change the provenance reported by the endpoint.
        monkeypatch.setattr(main, "rf_model", object())
        monkeypatch.setattr(main, "scaler", object())
        monkeypatch.setattr(main, "champion", None)
        return features

    monkeypatch.setattr(main, "make_features", change_model_after_features)
    explanation = client.post("/api/v1/predict/explain", json=PROJECT)
    assert explanation.status_code == 200, explanation.text
    assert scalers == [captured.scaler]
    assert explanation.json()["model_identity"] == model_identity
    assert explanation.json()["probability"] == assessed["success_probability"]


def test_explain_waterfall():
    r = client.post("/api/v1/predict/explain/waterfall", json=PROJECT)
    assert r.status_code == 200, r.text

def test_explain_beeswarm():
    r = client.get("/api/v1/explain/beeswarm")
    assert r.status_code == 200, r.text
