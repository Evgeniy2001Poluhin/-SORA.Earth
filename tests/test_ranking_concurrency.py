"""A ranking may run alongside other requests and keeps its serving model."""
import asyncio
from dataclasses import replace
from threading import Event

import httpx
import pytest

from app import main


def test_ranking_yields_to_health_and_keeps_model_across_reload(monkeypatch):
    captured = main.champion
    replacement = replace(captured, model=object())
    started, release, waited_too_long = Event(), Event(), Event()
    snapshots = []
    fields = {
        "total_score": 65.0,
        "environment_score": 67.0,
        "social_score": 65.0,
        "economic_score": 62.0,
        "success_probability": 51.0,
        "risk_level": "Medium",
    }

    def calculate(project, region, *, model_snapshot=None):
        snapshots.append(model_snapshot)
        if len(snapshots) == 1:
            started.set()
            if not release.wait(2):
                waited_too_long.set()
        return fields

    monkeypatch.setattr(main, "calculate_esg", calculate)

    async def drive():
        transport = httpx.ASGITransport(app=main.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            ranking = asyncio.create_task(client.post(
                "/api/v1/evaluate/ranking",
                json={"country": "Germany", "budget": 100000},
            ))
            try:
                assert await asyncio.to_thread(started.wait, 2)
                health = await client.get("/health")
                assert health.status_code == 200
                assert not waited_too_long.is_set(), "ranking blocked the event loop until the score was released"
                assert not ranking.done()
                monkeypatch.setattr(main, "champion", replacement)
            finally:
                release.set()
                response = await ranking

        assert response.status_code == 200, response.text
        assert response.json()["count"] == len(main.COUNTRIES)
        assert len(snapshots) == len(main.COUNTRIES)
        assert all(snapshot is captured for snapshot in snapshots)

    asyncio.run(drive())


PATH = "/api/v1/evaluate/ranking"
SAMPLE = dict(name="Synthetic", budget=12345.25, co2_reduction=0, social_impact=9,
              duration_months=36, region="France")
LONG = dict(project_name="Synthetic", budget_usd=12345.25, co2_reduction_tons_per_year=0,
            social_impact_score=9, project_duration_months=36, country="France")


@pytest.fixture()
def sweep(monkeypatch):
    from app.api import evaluate

    inputs, events = [], []
    original = main.calculate_esg

    def capture(project, *args, **kwargs):
        inputs.append((project.budget, project.co2_reduction, project.social_impact, project.duration_months))
        return original(project, *args, **kwargs)

    monkeypatch.setattr(main, "COUNTRIES", {key: main.COUNTRIES[key] for key in ("France", "Germany")})
    monkeypatch.setattr(main, "calculate_esg", capture)
    monkeypatch.setattr(evaluate, "log_simulation", lambda name, **kwargs: events.append(name))
    return inputs, events


@pytest.mark.parametrize("body", [
    {}, {"project": SAMPLE}, {"projects": [SAMPLE]}, {**SAMPLE, "budget_usd": 12345},
    {**SAMPLE, "project_name": "PRIVATE"}, {**LONG, "co2_reduction": 170},
    {**LONG, "region": "Germany"}, {**SAMPLE, "social_impact": True},
    {**SAMPLE, "budget": "PRIVATE"}, {**LONG, "project_duration_months": False},
    {**LONG, "population_density": 0}, {**SAMPLE, "gdp_per_capita": 50000},
])
def test_invalid_input_never_starts_a_country_sweep(client, sweep, body):
    response = client.post(PATH, json=body)
    assert response.status_code == 422
    assert "PRIVATE" not in response.text
    assert response.headers["cache-control"] == "private, no-store"
    assert sweep == ([], [])


@pytest.mark.parametrize("missing", ["champion", "model", "scaler"])
def test_missing_snapshot_refuses_ranking_before_a_sweep(client, sweep, monkeypatch, missing):
    current = None if missing == "champion" else replace(main.champion, **{missing: None})
    monkeypatch.setattr(main, "champion", current)
    response = client.post(PATH, json=SAMPLE)
    assert response.status_code == 503
    assert response.headers["cache-control"] == "private, no-store"
    assert sweep == ([], [])


def test_same_project_reaches_every_country_once_per_request(client, sweep):
    inputs, events = sweep
    results = []
    for body in (SAMPLE, LONG, {**LONG, **SAMPLE}):
        response = client.post(PATH, json=body)
        assert response.status_code == 200
        assert response.headers["cache-control"] == "private, no-store"
        result = response.json()
        assert {row["country"] for row in result["ranking"] if "total_score" in row} == set(main.COUNTRIES)
        assert not result.get("defaulted_inputs")
        results.append(result)
    assert results[0] == results[1] == results[2]
    assert inputs == [(12345.25, 0, 9, 36)] * 6
    assert events == ["country_ranking"] * 3


def test_short_ranking_request_discloses_defaults(client, sweep):
    response = client.post(PATH, json={"budget": 12345, "country": "France"})
    assert response.status_code == 200
    assert response.json()["defaulted_inputs"] == {
        "co2_reduction": 50, "social_impact": 5, "duration_months": 12,
    }
    assert sweep[0] == [(12345, 50, 5, 12)] * 2


@pytest.mark.parametrize(("key", "invalid"), [
    ("total_score", float("nan")), ("success_probability", 101), ("risk_level", "PRIVATE"),
    ("environment_score", True), ("social_score", -1), ("economic_score", float("inf")),
])
def test_bad_country_result_is_an_explicit_failure_without_losing_other_rows(
    client, sweep, monkeypatch, key, invalid
):
    calculate = main.calculate_esg

    def broken(project, *args, **kwargs):
        row = calculate(project, *args, **kwargs)
        if project.region == "France":
            row[key] = invalid
        return row

    monkeypatch.setattr(main, "calculate_esg", broken)
    response = client.post(PATH, json=SAMPLE)
    assert response.status_code == 200
    assert "PRIVATE" not in response.text
    result = response.json()
    assert result["count"] == 2
    good, missing = result["ranking"]
    assert good["country"] == "Germany" and "total_score" in good
    assert missing == {"country": "France", "error": "Score unavailable"}
    assert sweep[1] == ["country_ranking"]
