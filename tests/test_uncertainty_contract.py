"""Contract tests for POST /api/v1/predict/uncertainty.

The web client types this response in web/src/api/types.ts (UncertaintyResponse).
Those types drive what the UI reads, so a silent shape change here breaks
UncertaintyCard without any compile-time signal. These tests pinned the
contract before there was a `response_model` to check it: this file existed
first, and docs/API_CONTRACT_ROADMAP.md §4 P1 is what added the declaration
these tests were substituting for.
"""
import pytest
from fastapi.testclient import TestClient

from app.main import app

client = TestClient(app)

PROJECT = {
    "name": "Uncertainty Contract",
    "budget": 200000,
    "co2_reduction": 120,
    "social_impact": 7,
    "duration_months": 24,
    "region": "Germany",
}


@pytest.fixture(scope="module")
def payload():
    resp = client.post("/api/v1/predict/uncertainty", json=PROJECT)
    assert resp.status_code == 200, resp.text
    return resp.json()


def test_top_level_keys(payload):
    assert set(payload) == {
        "model_identity",
        "probability",
        "prediction",
        "tree_distribution",
        "confidence",
        "uncertainty",
        "reliability",
    }


def test_votes_keep_the_forest_and_scaler_captured_before_reload(monkeypatch, payload):
    from app import main

    assessment = client.post("/api/v1/evaluate", json=PROJECT)
    assert assessment.status_code == 200, assessment.text
    assessed = assessment.json()
    assert assessed["model_identity"] != "unknown"
    captured = main.champion
    original = main.make_features
    scalers = []

    def change_model_after_features(*args, **kwargs):
        scalers.append(kwargs.get("feature_scaler"))
        features = original(*args, **kwargs)
        # Simulate the globals changing after the request has captured the forest.
        monkeypatch.setattr(main, "rf_model", object())
        monkeypatch.setattr(main, "scaler", object())
        monkeypatch.setattr(main, "champion", None)
        return features

    monkeypatch.setattr(main, "make_features", change_model_after_features)
    response = client.post("/api/v1/predict/uncertainty", json=PROJECT)
    assert response.status_code == 200, response.text
    assert scalers == [captured.scaler]
    votes = response.json()
    assert votes["model_identity"] == assessed["model_identity"]
    assert votes["probability"] == assessed["success_probability"]
    assert votes["tree_distribution"] == payload["tree_distribution"]


@pytest.mark.parametrize("changes", [
    {"social_impact": "PRIVATE-VALUE"},
    {"social_impact": ["PRIVATE-VALUE"]},
    {"social_impact": None},
    {"social_impact": "NaN"},
    {"social_impact": 10 ** 400},
    {"social_impact": True},
    {"social_impact_score": False},
    {"co2_reduction": False},
    {"co2_reduction_tons_per_year": 10_000.01},
    {"duration_months": True},
    {"duration_months": 2.5},
    {"budget_usd": 12345},
    {"co2_reduction_tons_per_year": 50},
    {"social_impact_score": 8},
    {"social_impact": "PRIVATE-VALUE", "social_impact_score": 7},
    {"project_duration_months": 6},
    {"country": "France"},
    {"country": "PRIVATE-VALUE", "region": "PRIVATE-VALUE"},
    {"project": PROJECT},
    {"projects": [PROJECT]},
])
def test_bad_uncertainty_input_stops_before_features_without_echo(monkeypatch, changes):
    from app import main

    def unexpected(*args, **kwargs):
        pytest.fail("invalid inputs reached model features")

    monkeypatch.setattr(main, "make_features", unexpected)
    response = client.post("/api/v1/predict/uncertainty", json={**PROJECT, **changes})
    assert response.status_code == 422
    assert "PRIVATE-VALUE" not in response.text
    assert '"input":' not in response.text


@pytest.mark.parametrize("route", ["predict/uncertainty", "calibration/discrepancy"])
def test_a_non_object_project_is_rejected_without_returning_the_submission(route):
    response = client.post(f"/api/v1/{route}", json=[{"name": "PRIVATE-VALUE"}])
    assert response.status_code == 422
    assert "PRIVATE-VALUE" not in response.text


def test_uncertainty_preserves_explicit_zeros_fractions_and_equal_aliases(monkeypatch):
    from app import main

    seen = []
    original = main.make_features

    def capture(p, **kwargs):
        seen.append((p.budget, p.co2_reduction, p.social_impact, p.duration_months))
        return original(p, **kwargs)

    monkeypatch.setattr(main, "make_features", capture)
    short = dict(budget=1000.25, co2_reduction=0, social_impact=0, duration_months=1, region="Germany")
    long = dict(budget_usd="1000.25", co2_reduction_tons_per_year="0",
                social_impact_score="0", project_duration_months="1", country="Germany")
    for body in (short, long, {**short, **long}):
        response = client.post("/api/v1/predict/uncertainty", json=body)
        assert response.status_code == 200, response.text
    assert seen == [(1000.25, 0, 0, 1)] * 3


@pytest.mark.parametrize("route", ["predict/uncertainty", "calibration/discrepancy"])
def test_incomplete_champion_cannot_borrow_the_global_scaler(route, monkeypatch):
    from dataclasses import replace
    from app import main

    monkeypatch.setattr(main, "champion", replace(main.champion, scaler=None))
    response = client.post(f"/api/v1/{route}", json=PROJECT)
    assert response.status_code == 503
    assert set(response.json()) == {"detail"}


@pytest.fixture
def forest_votes(monkeypatch):
    from types import SimpleNamespace
    from app import main

    def estimator(proba):
        def predict(_features):
            if isinstance(proba, Exception):
                raise proba
            return [[1 - proba, proba]]
        return SimpleNamespace(predict_proba=predict)

    def request(probability, votes):
        model = estimator(probability)
        model.estimators_ = [estimator(value) for value in votes]
        monkeypatch.setattr(main, "champion", SimpleNamespace(model=model, scaler=main.champion.scaler))
        monkeypatch.setattr(main, "model_identity", lambda *_: "stub")
        return client.post("/api/v1/predict/uncertainty", json=PROJECT)
    return request


@pytest.mark.parametrize("bad", [
    True, float("nan"), float("inf"), -0.000001, 1.000001, RuntimeError("PRIVATE-VALUE"),
])
@pytest.mark.parametrize("source", ["forest", "tree"])
def test_corrupt_class_one_probability_returns_sanitized_503(forest_votes, bad, source):
    response = forest_votes(bad, [0.5]) if source == "forest" else forest_votes(0.5, [0.5, bad])
    assert response.status_code == 503
    assert set(response.json()) == {"detail"}
    assert str(bad) not in response.text


@pytest.mark.parametrize("source", ["forest", "tree"])
@pytest.mark.parametrize("matrix,classes", [
    ([[None, 0.75]], [0, 1]),
    ([[0.9, 0.75]], [0, 1]),
    ([[0.1, 0.75, 0.15]], [0, 1, 2]),
    ([[0.25, 0.75], [0.2, 0.8]], [0, 1]),
    ([[False, 1.0]], [0, 1]),
    ([[float("nan"), 0.75]], [0, 1]),
    ([["PRIVATE-VALUE", 0.75]], [0, 1]),
    ([[0.25, 0.75]], [1, 0]),
    ([[0.25, 0.75]], [1, 2]),
])
def test_one_complete_binary_distribution_per_project(monkeypatch, matrix, classes, source):
    from dataclasses import replace
    from types import SimpleNamespace
    from app import main

    def estimator(name):
        if source == name:
            return SimpleNamespace(predict_proba=lambda _: matrix, classes_=classes)
        return SimpleNamespace(predict_proba=lambda _: [[0.25, 0.75]], classes_=[0, 1])

    forest = estimator("forest")
    forest.estimators_ = [estimator("tree")]
    monkeypatch.setattr(main, "champion", replace(main.champion, model=forest))
    monkeypatch.setattr(main, "model_identity", lambda *_: "test-forest")
    response = client.post("/api/v1/predict/uncertainty", json=PROJECT)
    assert response.status_code == 503
    assert response.json() == {"detail": "Model probability unavailable"}


def test_float32_probabilities_allow_only_representation_noise():
    import numpy as np
    from types import SimpleNamespace
    from app.api.calibration import _model_probability

    model = SimpleNamespace(classes_=np.array([0., 1.]),
                            predict_proba=lambda _: np.array([[0.7, 0.3]], dtype=np.float32))
    assert _model_probability(model, None) == pytest.approx(0.3)


def test_empty_forest_returns_sanitized_503(forest_votes):
    response = forest_votes(0.0, [])
    assert response.status_code == 503
    assert set(response.json()) == {"detail"}


@pytest.mark.parametrize("p,votes", [(0.0, 0), (0.5, 2), (1.0, 2)])
def test_valid_probability_boundaries_and_vote_count(forest_votes, p, votes):
    response = forest_votes(p, [p, p])
    assert response.status_code == 200, response.text
    assert response.json()["probability"] == p * 100
    assert response.json()["tree_distribution"]["votes_for"] == votes


def test_prediction_block(payload):
    prediction = payload["prediction"]
    assert set(prediction) == {"mean", "median", "lower_90", "upper_90"}
    for key, value in prediction.items():
        assert isinstance(value, float), key


def test_tree_distribution_carries_p5_and_p95_and_votes_for(payload):
    """UncertaintyCard reads votes_for and n_trees; p5 / p95 stay in the response for API clients."""
    dist = payload["tree_distribution"]
    assert set(dist) == {"std", "n_trees", "min", "max", "p5", "p95", "votes_for"}
    assert isinstance(dist["n_trees"], int)
    assert isinstance(dist["votes_for"], int)
    assert dist["p5"] <= dist["p95"]
    assert dist["min"] <= dist["p5"]
    assert dist["p95"] <= dist["max"]
    assert 0 <= dist["votes_for"] <= dist["n_trees"]


def test_percentiles_match_prediction_bounds(payload):
    """p5/p95 are the same percentiles exposed as lower_90/upper_90."""
    dist = payload["tree_distribution"]
    prediction = payload["prediction"]
    assert dist["p5"] == prediction["lower_90"]
    assert dist["p95"] == prediction["upper_90"]


def test_uncertainty_block(payload):
    unc = payload["uncertainty"]
    assert set(unc) == {"method", "mean", "std", "ci_90", "n_trees"}
    assert isinstance(unc["ci_90"], list) and len(unc["ci_90"]) == 2
    assert unc["ci_90"][0] <= unc["ci_90"][1]


def test_confidence_and_reliability_are_the_same_enum(payload):
    allowed = {"high", "medium", "low"}
    assert payload["confidence"] in allowed
    assert payload["reliability"] in allowed
    assert payload["reliability"] == payload["confidence"]


def test_no_field_is_null(payload):
    """The endpoint has a single unconditional return, so nothing is optional."""

    def walk(node, path=""):
        if isinstance(node, dict):
            for key, value in node.items():
                walk(value, f"{path}.{key}" if path else key)
        elif isinstance(node, list):
            for i, value in enumerate(node):
                walk(value, f"{path}[{i}]")
        else:
            assert node is not None, path

    walk(payload)


def test_the_live_body_validates_against_the_declared_model(payload):
    """The model is not aspirational: the real handler's own output must pass it."""
    from app.schemas import UncertaintyOk

    validated = UncertaintyOk.model_validate(payload)
    # Round-tripped through JSON mode, not just accepted: a model that
    # silently dropped or renamed a field would still "validate" an extra key
    # away under pydantic's default mode, and this catches that by comparing
    # shape. `mode="json"` rather than the bare dump: `ci_90` is declared
    # `Tuple[float, float]` so field content matches the two-element array
    # this endpoint has always sent, and the default dump keeps it a Python
    # tuple, which is not what either the wire format or `payload` (parsed
    # from real JSON) ever contains.
    assert validated.model_dump(mode="json") == payload


def test_the_route_declares_the_contract():
    """The migration itself, at the route table.

    Every test above describes the handler's output and stays green if
    `response_model` is deleted -- measured on the sibling migrations in this
    series, every time. The declaration is what reaches `/openapi.json` and
    what the ratchet counts; without this assertion the contract could be
    undone and nothing here would notice.
    """
    from app.schemas import UncertaintyOk

    route = next(
        r for r in app.routes
        if getattr(r, "path", "") == "/api/v1/predict/uncertainty"
    )

    assert route.response_model is UncertaintyOk, (
        f"POST /api/v1/predict/uncertainty declares "
        f"{route.response_model!r}, not UncertaintyOk"
    )


def test_removing_the_declaration_fails_the_ratchet():
    """The ratchet must be able to tell this contract apart from a missing one.

    Runs the actual inventory script -- `collect()`, the same function
    `scripts/api_contract_inventory.py --ratchet` calls -- against a copy of
    the route source with `response_model=UncertaintyOk` deleted, and checks
    that the route it finds is uncovered. Not trusted by reasoning about the
    script; this is the mutant that proves it, over the real function rather
    than a description of it.
    """
    import sys
    import importlib
    import tempfile
    from pathlib import Path

    repo = Path(__file__).resolve().parents[1]
    sys.path.insert(0, str(repo / "scripts"))
    try:
        inventory = importlib.import_module("api_contract_inventory")
    finally:
        sys.path.pop(0)

    source = (repo / "app" / "api" / "calibration.py").read_text()
    mutated = source.replace(
        '@router.post("/predict/uncertainty", response_model=UncertaintyOk)',
        '@router.post("/predict/uncertainty")',
        1,
    )
    assert mutated != source, "the anchor this test patches is gone from calibration.py"

    with tempfile.TemporaryDirectory() as tmp:
        # `collect()` walks a real app_dir with `rglob`, so the mutated source
        # has to exist on disk under an `app/api/` shape -- feeding it a
        # parsed AST directly is not this function's contract.
        app_dir = Path(tmp) / "app"
        (app_dir / "api").mkdir(parents=True)
        (app_dir / "api" / "calibration.py").write_text(mutated)

        routes = inventory.collect(app_dir)
        target = next(
            r for r in routes
            if "POST" in r.methods and r.decl_path == "/predict/uncertainty"
        )

        assert target.response_model is None, (
            "the inventory still sees a response_model after it was deleted "
            "from the source; this test's mutation and the real ratchet are "
            "not looking at the same thing"
        )


@pytest.mark.parametrize("route", ["predict/uncertainty", "calibration/discrepancy"])
@pytest.mark.parametrize("body", [
    {}, {"project_name": "PRIVATE-TEST"}, {"category": "Solar Energy", "region": "Germany"},
    {"budget_us": 8000}, {"projects": [PROJECT]}, {"budget": True},
    {**PROJECT, "scenarios": [{}]}, {**PROJECT, "delta_budget": 10},
])
def test_diagnostics_cannot_replace_the_whole_project_with_defaults(monkeypatch, route, body):
    from app import main

    def unexpected(*args, **kwargs):
        pytest.fail("unusable diagnostic input reached model features")

    monkeypatch.setattr(main, "make_features", unexpected)
    response = client.post(f"/api/v1/{route}", json=body)
    assert response.status_code == 422
    assert response.headers["cache-control"] == "private, no-store"
    assert "PRIVATE-TEST" not in response.text
    assert set(response.json()) == {"detail"}


@pytest.mark.parametrize("route", ["predict/uncertainty", "calibration/discrepancy"])
def test_diagnostics_distinguish_implicit_inputs_from_explicit_zero(route):
    path = f"/api/v1/{route}"
    fields = {"budget_usd": 12345, "co2_reduction_tons_per_year": 0, "project_duration_months": 24}
    partial = client.post(path, json=fields)
    full = client.post(path, json={**fields, "social_impact_score": 5})
    for result in (partial, full):
        assert result.status_code == 200
        assert result.headers["cache-control"] == "private, no-store"
    assert partial.headers["x-sora-defaulted-fields"] == "social_impact"
    assert "x-sora-defaulted-fields" not in full.headers
    assert partial.json() == full.json()
