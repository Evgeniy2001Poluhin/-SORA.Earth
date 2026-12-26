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
    if not hasattr(runtime, "champion"):
        runtime.champion = SimpleNamespace(model=runtime.rf_model, scaler=object())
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
    (.6, .67, "consensus", {}),
    (.6, .670001, "moderate_disagreement", {}),
    (.6, .71, "moderate_disagreement", {}),
    (.6, .75, "moderate_disagreement", {}),
    (.6, .750001, "high_disagreement", {}),
    (.6, .83, "high_disagreement", {}),
])
def test_estimate_origins(tmp_path, base, calibrated, expected, copies):
    def model(proba):
        return SimpleNamespace(predict_proba=lambda _x: [[1 - proba, proba]])

    runtime = SimpleNamespace(
        rf_model=model(.6),
        ensemble_model_v2=None if base is None else model(base),
        make_features=lambda _p, *, feature_scaler: [1],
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
        make_features=lambda row, *, feature_scaler: captured.append(row) or [1],
    )
    api = FastAPI()
    api.include_router(calibration.router)
    with _model_runtime(runtime, tmp_path), TestClient(api, raise_server_exceptions=False) as client:
        yield lambda body: client.post("/calibration/discrepancy", json=body), captured


@pytest.mark.parametrize("body", [
    {"projects": [{"budget": 12000}]}, {"project": {"budget": 12000}},
    {"budget": 2000, "projects": [{"budget": 12000}]},
    {"country": "France", "region": "Germany"}, {"country": ["France"]},
    {"country": "private-detail"},
    {"budget": None}, {"budget": True}, {"budget": 10**400}, {"budget": -1},
    {"co2_reduction": "inf"}, {"co2_reduction": []}, {"social_impact": "NaN"},
    {"co2_reduction": 10_000.01}, {"co2_reduction": "1e100"},
    {"co2_reduction_tons_per_year": 10_000.01}, {"co2_reduction_tons_per_year": False},
    {"co2_reduction": 1, "co2_reduction_tons_per_year": 0},
    {"budget": 1000, "budget_usd": 2000}, {"budget_usd": None},
    {"duration_months": 24, "project_duration_months": 23}, {"project_duration_months": 0},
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


@pytest.mark.parametrize("body, expected", [
    ({}, 50), ({"co2_reduction": 0}, 0), ({"co2_reduction": 10_000}, 10_000),
    ({"co2_reduction_tons_per_year": 0}, 0),
    ({"co2_reduction_tons_per_year": "10000"}, 10_000),
    ({"co2_reduction": "1.25", "co2_reduction_tons_per_year": 1.25}, 1.25),
])
def test_comparison_uses_supplied_measurements_in_either_spelling(discrepancy_request, body, expected):
    post, captured = discrepancy_request
    response = post({"budget_usd": "12345.25", "project_duration_months": 36,
                     "social_impact_score": 0, **body})
    assert response.status_code == 200
    assert len(captured) == 1
    row = captured[0]
    assert (row.budget, row.duration_months, row.social_impact, row.co2_reduction) == (
        12345.25, 36, 0, expected,
    )


@pytest.mark.parametrize("location, expected", [
    ({"country": "France"}, "France"), ({"region": "Germany"}, "Germany"),
    ({"country": "Germany", "region": "Germany"}, "Germany"), ({}, "Europe"),
])
def test_comparison_forwards_location_to_both_ensemble_rows(tmp_path, location, expected):
    calls = []
    scored = []
    model = SimpleNamespace(predict_proba=lambda x: scored.append(x) or [[.4, .6]])
    runtime = SimpleNamespace(
        rf_model=model, ensemble_model_v2=model, make_features=lambda _p, *, feature_scaler: [1],
        make_features_v2=lambda _p, category, region: calls.append((category, region)) or [2],
    )
    api = FastAPI()
    api.include_router(calibration.router)
    with _model_runtime(runtime, tmp_path) as patch, TestClient(api) as client:
        (tmp_path / "ensemble_model_v2_cal.pkl").touch()
        patch.setattr(calibration, "pickle", SimpleNamespace(load=lambda _f: model))
        response = client.post("/calibration/discrepancy", json={
            "budget_usd": 12345, "category": "Wind Energy", **location,
        })
    assert response.status_code == 200
    assert calls == [("Wind Energy", expected)]
    assert scored == [[1], [2], [2]]
    assert scored[1] is scored[2]


@pytest.mark.parametrize("source", ["rf_v1", "stacking_v2", "calibrated_v2"])
@pytest.mark.parametrize("invalid", [float("nan"), -1e-8, 1.00000001, True, None, "0.5"])
def test_invalid_probability_never_contributes_to_a_verdict(tmp_path, source, invalid):
    def model(name):
        value = invalid if name == source else .5
        return SimpleNamespace(predict_proba=lambda _x: [[.5, value]])

    runtime = SimpleNamespace(
        rf_model=model("rf_v1"), ensemble_model_v2=model("stacking_v2"),
        make_features=lambda _p, *, feature_scaler: [1], make_features_v2=lambda *_args: [2],
    )
    api = FastAPI()
    api.include_router(calibration.router)
    with _model_runtime(runtime, tmp_path) as patch, TestClient(api, raise_server_exceptions=False) as client:
        (tmp_path / "ensemble_model_v2_cal.pkl").touch()
        patch.setattr(calibration, "pickle", SimpleNamespace(load=lambda _f: model("calibrated_v2")))
        response = client.post("/calibration/discrepancy", json={"budget": 5000})
    assert response.status_code == 503
    assert "recommendation" not in response.json()
    assert "consensus" not in response.json()


@pytest.mark.parametrize("votes, valid", [([0, 1], True), ([0, 2], False), ([0, float("nan")], False)])
def test_bad_tree_votes_do_not_corrupt_a_valid_comparison(tmp_path, votes, valid):
    trees = [SimpleNamespace(predict_proba=lambda _x, p=p: [[1 - p, p]]) for p in votes]
    model = SimpleNamespace(predict_proba=lambda _x: [[0, 1]], estimators_=trees)
    runtime = SimpleNamespace(
        rf_model=model, ensemble_model_v2=model,
        make_features=lambda _p, *, feature_scaler: [1], make_features_v2=lambda *_args: [2],
    )
    api = FastAPI()
    api.include_router(calibration.router)
    with _model_runtime(runtime, tmp_path) as patch, TestClient(api, raise_server_exceptions=False) as client:
        (tmp_path / "ensemble_model_v2_cal.pkl").touch()
        patch.setattr(calibration, "pickle", SimpleNamespace(load=lambda _f: model))
        response = client.post("/calibration/discrepancy", json={"budget": 5000})
    assert response.status_code == 200
    assert response.json()["consensus"]["weighted_proba"] == 1
    summary = response.json()["tree_uncertainty"]
    if valid:
        assert summary["n_trees"] == 2
        assert summary["ci_90"] == pytest.approx([.05, .95])
    else:
        assert summary == {}


@pytest.mark.parametrize("when", ["features", "prediction"])
def test_comparison_keeps_one_forest_and_scaler_during_reload(tmp_path, when):
    # A reload can happen before predict_proba or between that call and the tree summary.
    seen = []
    original_scaler = object()
    replacement = SimpleNamespace(
        model=SimpleNamespace(predict_proba=lambda _: [[.1, .9]], estimators_=[]),
        scaler=object(),
    )

    def reload_runtime():
        runtime.rf_model, runtime.scaler = replacement.model, replacement.scaler
        runtime.champion = replacement

    def features(_row, *, feature_scaler=None):
        seen.append(feature_scaler)
        if when == "features":
            reload_runtime()
        return [1]

    def predict(_row):
        if when == "prediction":
            reload_runtime()
        return [[.7, .3]]

    forest = SimpleNamespace(
        predict_proba=predict,
        estimators_=[SimpleNamespace(predict_proba=lambda _: [[.7, .3]])],
    )
    runtime = SimpleNamespace(
        champion=SimpleNamespace(model=forest, scaler=original_scaler),
        rf_model=forest, scaler=original_scaler, ensemble_model_v2=None, make_features=features,
    )
    api = FastAPI()
    api.include_router(calibration.router)
    with _model_runtime(runtime, tmp_path), TestClient(api) as client:
        response = client.post("/calibration/discrepancy", json={"budget": 12000})
    assert runtime.champion is replacement
    assert response.status_code == 200
    data = response.json()
    assert data["models"]["rf_v1"]["proba"] == .3
    assert data["tree_uncertainty"]["ci_90"] == [.3, .3]
    assert data["tree_uncertainty"]["n_trees"] == 1
    assert seen == [original_scaler]
    assert data["recommendation"] == "comparison_unavailable"
