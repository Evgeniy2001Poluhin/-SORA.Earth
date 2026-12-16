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


def test_explain_waterfall():
    r = client.post("/api/v1/predict/explain/waterfall", json=PROJECT)
    assert r.status_code == 200, r.text

def test_explain_beeswarm():
    r = client.get("/api/v1/explain/beeswarm")
    assert r.status_code == 200, r.text
