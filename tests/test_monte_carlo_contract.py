"""Every branch of POST /api/v1/evaluate/monte-carlo (docs/API_CONTRACT_ROADMAP.md).

Two defects, both of the shape this roadmap is about.

"Every simulation raised" answered 200 with `{"error": "no successful runs"}`.
A caller reading `mean` got `undefined`, and `undefined` reads as zero on the
way to a chart. It is not a state of the world; it is the service computing
nothing.

And `n` counted *successful* runs while reading as the number requested. Ask
for 1000, have 950 raise, and the answer said `n: 50` -- indistinguishable from
a request for 50. A distribution built from a twentieth of the sample presented
itself as a distribution.
"""
from __future__ import annotations

import importlib

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

evaluate_module = importlib.import_module("app.api.evaluate")
real_simulate_once = evaluate_module._simulate_once

OK_KEYS = {
    "status", "requested", "n", "failed", "mean", "stdev", "min", "max",
    "p10", "p50", "p90", "histogram", "reason_code",
}

REQUEST = {
    "project_name": "P",
    "region": "Sweden",
    "budget_usd": 150000,
    "co2_reduction_tons_per_year": 120,
    "social_impact_score": 8,
    "project_duration_months": 24,
    "n": 60,
}


@pytest.fixture(autouse=True)
def seam(monkeypatch):
    """Replace the two `app.main` seams so no test imports the application.

    Before the seams existed, every request in this file imported `app.main`
    inside the handler -- eight targeted cases took four minutes and exercised
    the application's startup rather than this contract. `_simulate_once` and
    `_region_name` are the whole surface that needs replacing.

    The default is a deterministic score, so a test that cares only about the
    envelope does not have to say anything about the simulation.
    """
    # The tracking module imports without I/O. Patching the endpoint only
    # here keeps the real telemetry functions available to later tests.
    monkeypatch.setattr(evaluate_module, "log_simulation", lambda *args, **kwargs: None)
    monkeypatch.setattr(evaluate_module, "_region_name", lambda region: "Europe")
    monkeypatch.setattr(evaluate_module, "_simulate_once", lambda req, region, jitter: 61.5)


@pytest.fixture()
def client() -> TestClient:
    app = FastAPI()
    app.include_router(evaluate_module.router, prefix="/api/v1")
    return TestClient(app, raise_server_exceptions=False)


def always_raises(exc: Exception):
    def _fail(*_a, **_k):
        raise exc

    return _fail


def post(client: TestClient, **overrides):
    return client.post("/api/v1/evaluate/monte-carlo", json={**REQUEST, **overrides})


@pytest.mark.parametrize("scores", [
    [0.10, 0.11, 0.12],  # decimal boundaries, minimum width
    [11, 11.02, 11.41],  # width 0.0205, published first upper bound 11.02
    [0, 5, 100],  # internal edge and inclusive final edge
    [0, 0, 0], [100, 100, 100],
])
def test_histogram_uses_the_reported_intervals(client, monkeypatch, scores):
    sample = scores * 20
    draws = iter(sample)
    monkeypatch.setattr(evaluate_module, "_simulate_once", lambda *_: next(draws))

    response = post(client, n=len(sample))
    assert response.status_code == 200
    data = response.json()
    edges = data["histogram"]["edges"]
    counts = data["histogram"]["counts"]
    assert len(edges) == 21 and len(counts) == 20
    assert sum(counts) == data["n"] == len(sample)
    assert (data["min"], data["max"]) == (min(sample), max(sample))
    assert all(lo < hi for lo, hi in zip(edges, edges[1:]))
    for i, count in enumerate(counts):
        lo, hi = edges[i:i + 2]
        assert count == sum(lo <= s < hi or (i == len(counts) - 1 and s == hi) for s in sample)


def test_a_computed_distribution_states_both_counts(client):
    r = post(client)

    assert r.status_code == 200
    body = r.json()
    assert set(body) == OK_KEYS
    assert body["status"] == "ok"
    assert body["n"] > 0
    assert body["failed"] == 0
    assert body["requested"] == body["n"] + body["failed"], "the invariant"
    assert body["reason_code"] is None, "nothing failed, so there is nothing to report"
    assert set(body["histogram"]) == {"edges", "counts"}


def test_requested_is_the_clamped_count_not_the_raw_input(client):
    """The endpoint clamps to [50, 5000]; `requested` reports what it will run."""
    body = post(client, n=1).json()

    assert body["requested"] == 50, "asking for 1 runs the floor, and says so"


def test_no_successful_run_is_a_failure_not_an_answer(client, monkeypatch):
    """The defect this file exists for: it used to be 200 with `{"error": ...}`."""
    monkeypatch.setattr(evaluate_module, "_simulate_once", always_raises(ValueError("boom")))

    r = post(client)

    assert r.status_code == 503, "computing nothing is not a distribution"
    body = r.json()
    assert body["status"] == "unavailable"
    assert body["reason_code"] == "no_successful_runs"
    assert body["n"] == 0
    assert body["failed"] == 60
    assert body["requested"] == 60
    assert body["requested"] == body["n"] + body["failed"], "the invariant holds on failure too"


@pytest.mark.parametrize(
    "extra, expected_category",
    [({}, "Solar Energy"), ({"category": "Wind Energy"}, "Wind Energy"), ({"category": None}, None)],
)
def test_preserves_project_category_in_every_sample(client, monkeypatch, extra, expected_category):
    sampled = []

    def score(req, region, jitter):
        fields = evaluate_module._clamped_sample(req, jitter)
        sampled.append(evaluate_module.Project(**fields))
        return 61.5

    monkeypatch.setattr(evaluate_module, "_simulate_once", score)

    response = post(client, **extra)

    assert response.status_code == 200
    assert len(sampled) == REQUEST["n"]
    assert {project.category for project in sampled} == {expected_category}


def test_the_failure_body_carries_no_number_a_caller_could_chart(client, monkeypatch):
    monkeypatch.setattr(evaluate_module, "_simulate_once", always_raises(ValueError("boom")))

    body = post(client).json()

    for absent in ("mean", "p50", "histogram", "stdev"):
        assert absent not in body, absent


def test_the_exception_text_is_not_returned(client, monkeypatch):
    """`except Exception: continue` discarded the reason; nothing replaced it
    with the exception's text, and nothing should."""
    secret = "connection string postgresql://sora:hunter2@db/esg"
    monkeypatch.setattr(evaluate_module, "_simulate_once", always_raises(RuntimeError(secret)))

    assert "hunter2" not in post(client).text


def test_a_partial_sample_says_so_rather_than_shrinking_n_silently(client, monkeypatch):
    """`n` below `requested` used to be invisible: it read as the request."""
    calls = {"i": 0}

    def flaky(*_a, **_k):
        calls["i"] += 1
        if calls["i"] % 2:
            raise ValueError("every other one")
        return 61.5

    monkeypatch.setattr(evaluate_module, "_simulate_once", flaky)

    body = post(client).json()

    assert body["status"] == "ok"
    assert body["requested"] == 60
    assert 0 < body["n"] < 60, "half the simulations raised"
    assert body["failed"] == 60 - body["n"]
    assert body["requested"] == body["n"] + body["failed"], "the invariant"
    assert body["reason_code"] == "partial_sample", "the shortfall is stated, not inferred"


def test_the_retired_error_field_is_gone(client, monkeypatch):
    monkeypatch.setattr(evaluate_module, "_simulate_once", always_raises(ValueError("boom")))

    assert "error" not in post(client).json()


def test_openapi_declares_both_branches(client):
    schema = client.get("/openapi.json").json()
    op = schema["paths"]["/api/v1/evaluate/monte-carlo"]["post"]

    assert "503" in op["responses"], "the failure branch must be declared"

    components = schema["components"]["schemas"]
    assert OK_KEYS <= set(components["MonteCarloOk"]["properties"])
    assert {"status", "requested", "n", "failed", "reason_code"} <= set(
        components["MonteCarloUnavailable"]["properties"]
    )


# --- what happens to input the request model does not bound -------------------


def test_out_of_range_input_is_clamped_rather_than_raising():
    """Answers the question "should bad input be a 422 instead of a 503?".

    `_MCRequest` bounds nothing: a negative budget or a social score of 400
    passes validation. The endpoint does not reject them and does not fail on
    them either -- it clamps every field into the range `calculate_esg`
    accepts, before simulating. So invalid input does not become a thousand
    internal exceptions, and a 503 from this endpoint really does mean the
    service failed rather than the caller.

    Tested against `_clamped_sample`, which is pure and imports nothing. The
    first version replaced `sys.modules["app.main"]` with a stub, which worked
    locally under `--noconftest` and broke in CI: `conftest.py` does
    `from app.main import app`, and the stub had no `app`. Poisoning a shared
    module to test one function is too wide a blast radius -- the function is
    now separable instead.
    """
    req = evaluate_module._MCRequest(
        project_name="P", region="Nowhere",
        budget_usd=-5_000, co2_reduction_tons_per_year=-1,
        social_impact_score=400, project_duration_months=-12,
    )

    fields = evaluate_module._clamped_sample(req, lambda v: v)

    assert fields["budget_usd"] == 1000.0, "a negative budget is floored"
    assert fields["co2_reduction_tons_per_year"] == 1.0
    assert fields["social_impact_score"] == 10.0, "400 is capped at the scale's top"
    assert fields["project_duration_months"] == 1, "a negative duration is floored"


def test_simulation_matches_assessment_scores_when_probability_models_are_unavailable(client, monkeypatch):
    from app import main

    def full_assessment(req, region, jitter):
        project = evaluate_module.Project(**evaluate_module._clamped_sample(req, jitter))
        return main.calculate_esg(project, region)["total_score"]

    monkeypatch.setattr(evaluate_module, "_simulate_once", full_assessment)
    expected = post(client, n=50, project_duration_months=37)
    assert expected.status_code == 200 and expected.json()["n"] == 50

    class UnavailableModel:
        def predict_proba(self, features):
            raise RuntimeError("probability model unavailable")

    monkeypatch.setattr(main, "rf_model", UnavailableModel())
    monkeypatch.setattr(main, "ensemble_model_v2", UnavailableModel())
    monkeypatch.setattr(evaluate_module, "_simulate_once", real_simulate_once)

    result = post(client, n=50, project_duration_months=37)

    assert result.status_code == 200, result.text
    assert result.json() == expected.json()


def test_valid_project_at_input_ceilings_completes_every_sample(client, monkeypatch):
    projects = []

    def score(req, region, jitter):
        fields = evaluate_module._clamped_sample(req, jitter)
        projects.append(evaluate_module.Project(**fields))
        return 61.5

    monkeypatch.setattr(evaluate_module, "_simulate_once", score)

    response = post(
        client, budget_usd=100_000_000_000, co2_reduction_tons_per_year=10_000,
        project_duration_months=120, social_impact_score=10,
    )

    assert response.status_code == 200
    result = response.json()
    assert (result["requested"], result["n"], result["failed"]) == (60, 60, 0)
    assert sum(result["histogram"]["counts"]) == 60
    assert min(p.budget for p in projects) < max(p.budget for p in projects) == 100_000_000_000
    assert min(p.co2_reduction for p in projects) < max(p.co2_reduction for p in projects) == 10_000
    assert min(p.duration_months for p in projects) < max(p.duration_months for p in projects) == 120


def test_the_clamps_leave_a_valid_sample_alone():
    """A negative control: clamping that changed everything would pass the
    test above while destroying the simulation."""
    req = evaluate_module._MCRequest(
        project_name="P", region="Sweden",
        budget_usd=150_000, co2_reduction_tons_per_year=120,
        social_impact_score=8, project_duration_months=24,
    )

    fields = evaluate_module._clamped_sample(req, lambda v: v)

    assert fields["budget_usd"] == 150_000
    assert fields["co2_reduction_tons_per_year"] == 120
    assert fields["social_impact_score"] == 8
    assert fields["project_duration_months"] == 24


@pytest.mark.parametrize("co2,social", [(0, 0), (0.25, 0.125)])
def test_simulation_uses_the_same_country_and_subunit_inputs_for_both_spellings(
    client, monkeypatch, co2, social
):
    samples = []

    def score(req, region, jitter):
        fields = evaluate_module._clamped_sample(req, jitter)
        samples.append((fields["project_name"], fields["region"], fields["budget_usd"],
                        fields["co2_reduction_tons_per_year"], fields["social_impact_score"],
                        fields["project_duration_months"]))
        return 73

    monkeypatch.setattr(evaluate_module, "_simulate_once", score)
    cases = (
        dict(project_name="Nord", country="France", budget_usd=12345.25,
             co2_reduction_tons_per_year=co2, social_impact_score=social, project_duration_months=36),
        dict(name="Nord", region="France", budget=12345.25,
             co2_reduction=co2, social_impact=social, duration_months=36),
    )
    for payload in (*cases, {**cases[0], **cases[1]}):
        samples.clear()
        r = client.post("/api/v1/evaluate/monte-carlo", json={**payload, "n": 50})
        assert r.status_code == 200 and r.json()["n"] == len(samples) == 50
        assert all(name == "Nord" and country == "France" for name, country, *_ in samples)
        assert all(0.85 * co2 <= c <= 1.15 * co2 and 0.85 * social <= s <= 1.15 * social
                   for _, _, _, c, s, _ in samples)
        assert r.headers["cache-control"] == "private, no-store"
        if payload is cases[0]:
            reference = samples.copy()
        else:
            assert samples == reference


@pytest.mark.parametrize("extra", [
    {"country": "France"}, {"region": "PRIVATE"}, {"co2_reduction": 170},
    {"project": REQUEST}, {"projects": [REQUEST]}, {"name": "PRIVATE"},
    {"budget_usd": "PRIVATE"}, {"social_impact_score": True}, {"project_duration_months": False},
    {"renewable_share": 25}, {"population_density": 0}, {"n": True}, {"noise": "NaN"},
])
def test_bad_simulation_input_is_private_and_never_starts_sampling(client, monkeypatch, extra):
    def unexpected(*args, **kwargs):
        pytest.fail("No samples or shared telemetry for a refused request")

    monkeypatch.setattr(evaluate_module, "_simulate_once", unexpected)
    monkeypatch.setattr(evaluate_module, "log_simulation", unexpected)
    r = post(client, **extra)
    assert r.status_code == 422
    assert "PRIVATE" not in r.text
    assert r.headers["cache-control"] == "private, no-store"


@pytest.mark.parametrize("bad", [True, float("nan"), float("inf"), -0.01, 100.01])
def test_invalid_scores_cannot_skew_the_distribution(client, monkeypatch, bad):
    scores = iter([bad, 37] * 30)
    monkeypatch.setattr(evaluate_module, "_simulate_once", lambda *_: next(scores))
    r = post(client)
    assert r.status_code == 200
    data = r.json()
    assert data["reason_code"] == "partial_sample"
    assert (data["n"], data["failed"], data["mean"]) == (30, 30, 37)
    assert sum(data["histogram"]["counts"]) == 30
    monkeypatch.setattr(evaluate_module, "_simulate_once", lambda *_: bad)
    failed = post(client)
    assert failed.status_code == 503
    assert failed.json()["failed"] == 60 and failed.json()["n"] == 0
    assert failed.headers["cache-control"] == "private, no-store"
