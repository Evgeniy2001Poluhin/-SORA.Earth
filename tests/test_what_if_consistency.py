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


def test_custom_budget_changes_are_scored_in_order_for_the_submitted_project(monkeypatch):
    from app.api import evaluate as api

    changes = [0.1, -0.1, 0]
    project = {**PROJECT, "budget": 12345.25, "co2_reduction": 0, "country": "France"}
    logged = []
    observed = []
    current = main.champion
    calculate = main.calculate_esg

    def track(data, *args, **kwargs):
        observed.append((data.budget, data.co2_reduction, data.region, kwargs.get("model_snapshot")))
        return calculate(data, *args, **kwargs)

    monkeypatch.setattr(main, "calculate_esg", track)
    monkeypatch.setattr(api, "log_simulation", lambda name, **event: logged.append((name, event)))
    response = client.post("/api/v1/what-if", json={
        "project": project, "scenarios": [{"delta_budget": delta} for delta in changes],
    })
    assert response.status_code == 200
    amounts = [13579.775, 11110.725, 12345.25]
    assert [row[0] for row in observed] == [project["budget"], *amounts]
    assert all(c == 0 and country == "France" and snapshot is current for _, c, country, snapshot in observed)
    assert response.headers["cache-control"] == "private, no-store"
    data = response.json()
    assert [s["delta_budget"] for s in data["scenarios"]] == changes
    assert [s["new_value"] for s in data["scenarios"]] == amounts
    for scenario in data["scenarios"]:
        expected = calculate(api.Project(**{**project, "budget": scenario["new_value"]}), "Europe")
        assert scenario["new_score"] == expected["total_score"]
        assert scenario["new_probability"] == expected["success_probability"]
        assert scenario["score_change"] == round(expected["total_score"] - data["base"]["total_score"], 2)
        assert scenario["prob_change"] == round(expected["success_probability"] - data["base"]["success_probability"], 2)
    assert len(logged) == 1 and logged[0][0] == "what_if"
    assert logged[0][1]["metrics"]["variants"] == len(changes)


@pytest.mark.parametrize("body", [
    {}, {"projects": [PROJECT]}, {**PROJECT, "project_name": "PRIVATE"},
    {**PROJECT, "budget_usd": 1234}, {**PROJECT, "co2_reduction": False},
    {**PROJECT, "forest_area": 0}, {**PROJECT, "scenarios": [{"delta_budget": 0.1}]},
    {"project": PROJECT, "country": "France", "scenarios": [{"delta_budget": 0.2}]},
    {"project": {**PROJECT, "region": "France"}, "scenarios": [{"delta_budget": 0.2}]},
    {"project": PROJECT, "scenarios": []},
    {"project": PROJECT, "scenarios": [{"delta_budget": 0.1}] * 5},
    {"project": PROJECT, "scenarios": [{"delta_budget": True}]},
    {"project": PROJECT, "scenarios": [{"delta_budget": "PRIVATE"}]},
    {"project": PROJECT, "scenarios": [{"delta_budget": 0.5, "extra": 0.2}]},
    {"project": PROJECT, "scenarios": [{"delta_budget": 0.2}, {"delta_budget": -0.999}]},
    {"project": PROJECT, "scenarios": [{"delta_budget": 10000000}]},
])
def test_bad_scenario_never_runs_or_logs_a_default_project(monkeypatch, body):
    from app.api import evaluate as api

    def unexpected(*args, **kwargs):
        pytest.fail("Scoring and shared telemetry must not start for rejected input")

    monkeypatch.setattr(main, "calculate_esg", unexpected)
    monkeypatch.setattr(api, "log_simulation", unexpected)
    response = client.post("/api/v1/what-if", json=body)
    assert response.status_code == 422
    assert response.headers["cache-control"] == "private, no-store"
    assert "PRIVATE" not in response.text


@pytest.mark.parametrize("problem", ["missing_scaler", "bad_probability", "bad_baseline"])
def test_failed_scenario_never_returns_a_misleading_comparison(monkeypatch, problem):
    from app.api import evaluate as api

    calculate = main.calculate_esg
    logged = []
    monkeypatch.setattr(api, "log_simulation", lambda *args, **kwargs: logged.append(kwargs))

    def invalid(data, *args, **kwargs):
        result = calculate(data, *args, **kwargs)
        if problem == "bad_probability" and data.budget != PROJECT["budget"]:
            result["success_probability"] = 120
        if problem == "bad_baseline" and data.budget == PROJECT["budget"]:
            result["total_score"] = -1
        return result

    monkeypatch.setattr(main, "calculate_esg", invalid)
    if problem == "missing_scaler":
        monkeypatch.setattr(main, "champion", replace(main.champion, scaler=None))
    r = client.post("/api/v1/what-if", json=PROJECT)
    assert r.status_code == 503
    assert r.headers["cache-control"] == "private, no-store"
    assert "variations" not in r.json()
    assert not logged


def test_legacy_flat_what_if_makes_default_duration_explicit():
    payload = {"budget": 12345.25, "co2_reduction": 0, "social_impact": 8, "region": "France"}
    legacy = client.post("/api/v1/what-if", json=payload)
    explicit = client.post("/api/v1/what-if", json={**payload, "duration_months": 12})
    assert legacy.status_code == explicit.status_code == 200
    assert legacy.json()["defaulted_inputs"] == {"duration_months": 12}
    assert legacy.json()["variations"] == explicit.json()["variations"]
    assert "defaulted_inputs" not in explicit.json()
    for key in ("budget", "co2_reduction", "social_impact"):
        missing = {k: v for k, v in payload.items() if k != key}
        assert client.post("/api/v1/what-if", json=missing).status_code == 422
