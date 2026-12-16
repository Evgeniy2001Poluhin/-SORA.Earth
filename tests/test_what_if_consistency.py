"""What-If keeps one model and evaluates only valid scenario inputs."""

from dataclasses import replace

import numpy as np
import pytest
from fastapi.testclient import TestClient

from app import main


client = TestClient(main.app, raise_server_exceptions=False)
PROJECT = {
    "name": "Synthetic What-If",
    "budget": 100000,
    "co2_reduction": 50,
    "social_impact": 7,
    "duration_months": 12,
    "country": "Germany",
}


def test_what_if_does_not_mix_champions_across_variants(monkeypatch):
    expected = client.post("/api/v1/what-if", json=PROJECT)
    assert expected.status_code == 200, expected.text
    original = main.calculate_esg
    captured = main.champion
    identity = main.model_identity(captured.model, captured)
    assert identity != "unknown"
    assert any(v["new_probability"] != 99.0 for v in expected.json()["variations"].values())
    calls = []

    class OtherForest:
        def predict_proba(self, features):
            return np.tile([0.01, 0.99], (len(features), 1))

    replacement = replace(captured, model=OtherForest())

    def calculate_and_reload(*args, **kwargs):
        result = original(*args, **kwargs)
        calls.append(kwargs.get("model_snapshot"))
        if len(calls) == 1:
            monkeypatch.setattr(main, "rf_model", replacement.model)
            monkeypatch.setattr(main, "champion", replacement)
        return result

    monkeypatch.setattr(main, "calculate_esg", calculate_and_reload)
    result = client.post("/api/v1/what-if", json=PROJECT)
    assert result.status_code == 200, result.text
    assert result.json()["variations"] == expected.json()["variations"]
    assert calls == [captured] * 5
    assert result.json()["base"]["model_identity"] == identity


def test_what_if_uses_assessed_limits_for_each_perturbation():
    response = client.post("/api/v1/what-if", json={
        **PROJECT,
        "budget": 100_000_000_000,
        "co2_reduction": 10000,
        "social_impact": 10,
        "duration_months": 1,
    })
    assert response.status_code == 200, response.text
    scenarios = response.json()["variations"]
    assert {name: scenario["new_value"] for name, scenario in scenarios.items()} == {
        "budget": 100_000_000_000, "co2_reduction": 10000, "social_impact": 10, "duration_months": 1,
    }
    assert all(scenario["score_change"] == 0 and scenario["prob_change"] == 0 for scenario in scenarios.values())


def test_what_if_reports_the_fractional_values_it_scored():
    response = client.post("/api/v1/what-if", json={
        **PROJECT, "budget": 1234.25, "co2_reduction": 52.125, "social_impact": 5.75,
    })
    assert response.status_code == 200, response.text
    scenarios = response.json()["variations"]
    assert scenarios["budget"]["new_value"] == pytest.approx(1481.1)
    assert scenarios["co2_reduction"]["new_value"] == 72.125
    assert scenarios["social_impact"]["new_value"] == 7.75
