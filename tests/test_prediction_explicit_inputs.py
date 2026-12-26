"""An estimate requires an explicit, unambiguous set of project metrics."""
import pytest

import app.main as main
from app.api import predict


BASE = "/api/v1/predict"
COMPARE = BASE + "/compare"
NEURAL = BASE + "/neural"
MODELS = "/api/v1/analytics/model-compare"
PATHS = [BASE, BASE + "/stacking", COMPARE, NEURAL, MODELS]
SHORT = dict(name="Synthetic A", budget=97000, co2_reduction=0, social_impact=7, duration_months=18)
LONG = dict(project_name="Synthetic A", budget_usd="97000", co2_reduction_tons_per_year="0",
            social_impact_score=7, project_duration_months=18)


def payload(path, project):
    if path == COMPARE:
        return {"projects": [{**SHORT, "name": "First"}, project]}
    return project


@pytest.fixture
def no_scoring(monkeypatch):
    def unexpected(*args, **kwargs):
        pytest.fail("invalid inputs reached inference or a shared store")

    monkeypatch.setattr(main, "make_features", unexpected)
    for name in ("cache_get", "cache_set", "log_prediction", "_log_csv"):
        monkeypatch.setattr(predict, name, unexpected)


def assert_refused(response):
    assert response.status_code == 422
    assert response.headers["cache-control"] == "private, no-store"
    assert "PRIVATE-TEST" not in response.text and '"input":' not in response.text
    assert set(response.json()) == {"detail"}


@pytest.mark.parametrize("path", PATHS)
@pytest.mark.parametrize("project", [
    {}, {"project": SHORT},
    {**SHORT, "budget_usd": 108000}, {**SHORT, "project_name": "PRIVATE-TEST"},
    {**SHORT, "social_impact": True}, {**SHORT, "co2_reduction": "PRIVATE-TEST"},
    {**SHORT, "scenarios": [{}]}, {**SHORT, "population_density": 7},
    *[{k: v for k, v in SHORT.items() if k != missing}
      for missing in ("budget", "co2_reduction", "social_impact", "duration_months")],
])
def test_bad_row_refuses_entire_request_before_features_cache_or_log(client, no_scoring, path, project):
    assert_refused(client.post(path, json=payload(path, project)))


@pytest.mark.parametrize("body", [
    {"projects": []}, {"project": SHORT}, {"projects": [SHORT], "project": {"name": "PRIVATE-TEST"}},
    {"projects": {"name": "PRIVATE-TEST"}}, {"projects": [SHORT, "PRIVATE-TEST"]},
])
def test_malformed_compare_envelope_does_not_echo_project(client, no_scoring, body):
    assert_refused(client.post(COMPARE, json=body))


@pytest.mark.parametrize("path", PATHS)
def test_supported_spellings_send_the_exact_values_to_the_model(client, monkeypatch, path):
    seen = []
    original = main.make_features

    def observe(data, **kwargs):
        seen.append((data.budget, data.co2_reduction, data.social_impact, data.duration_months))
        return original(data, **kwargs)

    monkeypatch.setattr(main, "make_features", observe)
    monkeypatch.setattr(predict, "cache_get", lambda *_: None)
    for name in ("cache_set", "log_prediction", "_log_csv"):
        monkeypatch.setattr(predict, name, lambda *_: None)
    if path == NEURAL:
        monkeypatch.setattr(main, "nn_model", object())
        monkeypatch.setattr(predict, "_nn_forward", lambda *_: .4)
    for fields in (SHORT, LONG, {**SHORT, **LONG}):
        seen.clear()
        response = client.post(path, json=payload(path, fields))
        assert response.status_code == 200
        assert seen == [(97000, 0, 7, 18)] * (2 if path == COMPARE else 1)
        assert response.headers["cache-control"] == "private, no-store"
