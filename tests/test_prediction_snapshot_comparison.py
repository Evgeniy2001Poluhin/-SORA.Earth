"""Prediction comparisons must be atomic, including the refusal path."""
from dataclasses import replace
from types import SimpleNamespace

import pytest

import app.main as main
from app.api import predict


PROJECT = dict(name="Synthetic A", budget=100000, co2_reduction=150, social_impact=7, duration_months=24)
STACK = "/api/v1/predict/stacking"
COMPARE = "/api/v1/predict/compare"
MODELS = "/api/v1/analytics/model-compare"
BATCH = {"projects": [PROJECT, {**PROJECT, "name": "Synthetic B", "budget": 200000}]}


def snapshot(version, probability, threshold):
    model = SimpleNamespace(classes_=[0, 1], predict_proba=lambda _: [[1 - probability, probability]])
    source = replace(main.champion.source, source="seed", version=version)
    return replace(main.champion, model=model, best_threshold=threshold, source=source)


def serve(monkeypatch, current):
    monkeypatch.setattr(main, "champion", current)
    monkeypatch.setattr(main, "rf_model", current.model)
    monkeypatch.setattr(main, "scaler", current.scaler)
    monkeypatch.setattr(main, "best_threshold", current.best_threshold)


@pytest.fixture
def stores(monkeypatch):
    entries, events = {}, []
    monkeypatch.setattr(main, "nn_model", None)
    monkeypatch.setattr(predict, "cache_get", entries.get)
    monkeypatch.setattr(predict, "cache_set", lambda k, v: entries.update({k: dict(v)}))
    monkeypatch.setattr(predict, "log_prediction", lambda *args: events.append("log"))
    return entries, events


def refused(response):
    assert response.status_code == 503
    assert response.headers["cache-control"] == "private, no-store"
    assert set(response.json()) == {"detail"}


def test_reload_mid_batch_never_mixes_models_or_thresholds(client, monkeypatch, stores):
    first, second = snapshot("first", .6, .4), snapshot("second", .2, .8)
    serve(monkeypatch, first)
    scalers = []
    original = main.make_features

    def observe(*args, **kwargs):
        scalers.append(kwargs.get("feature_scaler"))
        return original(*args, **kwargs)

    def reload(_):
        serve(monkeypatch, second)
        return [[.4, .6]]

    first.model.predict_proba = reload
    monkeypatch.setattr(main, "make_features", observe)
    for expected, threshold, probability, prediction in [(first, .4, 60, 1), (second, .8, 20, 0)]:
        response = client.post(COMPARE, json=BATCH)
        assert response.status_code == 200
        data = response.json()
        assert [(p["probability"], p["prediction"]) for p in data["projects"]] == [(probability, prediction)] * 2
        assert data["threshold"] == threshold
        assert scalers[-2:] == [expected.scaler] * 2
        assert response.headers["cache-control"] == "private, no-store"
        assert data["outcome_validated"] is False
    assert stores == ({}, [])


def test_stacking_cache_is_specific_to_weights_threshold_and_features(client, monkeypatch, stores):
    entries, events = stores
    for version, threshold, probability, prediction in [
        ("v1", .4, .6, 1), ("v1", .8, .6, 0), ("v2", .8, .9, 1),
    ]:
        serve(monkeypatch, snapshot(version, probability, threshold))
        response = client.post(STACK, json=PROJECT)
        data = response.json()
        assert data["prediction"] == prediction and data["probability"] == probability * 100
        assert data["threshold"] == threshold
        assert "cached" not in data
        assert client.post(STACK, json=PROJECT).json() == {**data, "cached": True}
        assert response.headers["cache-control"] == "private, no-store"
    original = main.make_features
    monkeypatch.setattr(main, "make_features", lambda *a, **kw: original(*a, **kw) + .125)
    assert "cached" not in client.post(STACK, json=PROJECT).json()
    assert len(entries) == 4 and events == ["log"] * 4
    assert all("cached" not in entry for entry in entries.values())


def test_unidentified_forest_is_never_cached(client, monkeypatch, stores):
    serve(monkeypatch, snapshot(None, .6, .4))
    assert client.post(STACK, json=PROJECT).status_code == 200
    assert stores == ({}, ["log"])


@pytest.mark.parametrize("route", [STACK, COMPARE, MODELS])
@pytest.mark.parametrize("threshold", [True, 1.01, -.01])
def test_bad_threshold_never_emits_a_decision(client, monkeypatch, stores, route, threshold):
    serve(monkeypatch, snapshot("v1", .6, threshold))
    refused(client.post(route, json=BATCH if route == COMPARE else PROJECT))
    assert stores == ({}, [])


@pytest.mark.parametrize("route", [STACK, COMPARE, MODELS])
@pytest.mark.parametrize("matrix,classes", [
    ([[.55, .7]], [0, 1]), ([[.4, .6]], [1, 0]),
    ([[.4, .6], [.5, .5]], [0, 1]), ([[.3, .6, .1]], [0, 1]),
])
def test_invalid_distribution_cannot_be_ranked_or_cached(client, monkeypatch, stores, route, matrix, classes):
    current = snapshot("v1", .6, .4)
    current.model.classes_ = classes
    current.model.predict_proba = lambda _: matrix
    serve(monkeypatch, current)
    refused(client.post(route, json=BATCH if route == COMPARE else PROJECT))
    assert stores == ({}, [])


def test_failure_on_last_project_discards_the_whole_comparison(client, monkeypatch, stores):
    current = snapshot("v1", .6, .4)
    results = iter([[[.4, .6]], [[.5, .8]]])
    current.model.predict_proba = lambda _: next(results)
    serve(monkeypatch, current)
    before = predict.METRICS.get("predictions_total")
    refused(client.post(COMPARE, json=BATCH))
    assert predict.METRICS.get("predictions_total") == before
    assert stores == ({}, [])


@pytest.mark.parametrize("route", [STACK, COMPARE, MODELS])
def test_bad_transform_fails_before_scoring_or_access_to_cache(client, monkeypatch, stores, route):
    def broken(_):
        raise ValueError("private diagnostic")

    current = replace(snapshot("v1", .6, .4), scaler=SimpleNamespace(transform=broken))
    serve(monkeypatch, current)
    monkeypatch.setattr(predict, "cache_get", lambda *_: pytest.fail("used stale entry"))
    current.model.predict_proba = lambda _: pytest.fail("ran model")
    response = client.post(route, json=BATCH if route == COMPARE else PROJECT)
    refused(response)
    assert "private diagnostic" not in response.text
    assert stores == ({}, [])
