import sys, os
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import pytest
from fastapi.testclient import TestClient
from app.main import app, make_features_v2
from app.validators import ProjectInput

client = TestClient(app)

SAMPLE = {"budget": 50000, "co2_reduction": 40, "social_impact": 5, "duration_months": 12}

# --- make_features_v2 unit tests ---

def test_make_features_v2_shape():
    p = ProjectInput(**SAMPLE)
    df = make_features_v2(p, "Solar Energy", "Europe")
    assert df.shape == (1, 12), f"Expected (1,12) with GDP, got {df.shape}"

def test_make_features_v2_no_nan():
    p = ProjectInput(**SAMPLE)
    df = make_features_v2(p, "Wind Energy", "Asia")
    assert not df.isnull().values.any(), "NaN values in features"

def test_make_features_v2_unknown_category_fallback():
    p = ProjectInput(**SAMPLE)
    df = make_features_v2(p, "UnknownCategory", "UnknownRegion")
    assert df.shape == (1, 12)

@pytest.mark.parametrize("category,region", [
    ("Solar Energy", "Europe"),
    ("Wind Energy", "Asia"),
    ("Hydro", "Africa"),
])
def test_make_features_v2_parametrized(category, region):
    p = ProjectInput(**SAMPLE)
    df = make_features_v2(p, category, region)
    assert df.shape == (1, 12)

# --- /predict endpoint tests ---

def test_predict_returns_both_probabilities():
    r = client.post("/api/v1/predict", json=SAMPLE)
    assert r.status_code == 200
    d = r.json()
    assert "probability" in d, "Missing v1 probability"
    assert "probability_v2" in d, "Missing v2 probability"

def test_predict_probability_range():
    r = client.post("/api/v1/predict", json=SAMPLE)
    d = r.json()
    assert 0 <= d["probability"] <= 100
    assert 0 <= d["probability_v2"] <= 100

def test_predict_v2_not_none():
    r = client.post("/api/v1/predict", json=SAMPLE)
    assert r.json()["probability_v2"] is not None

def test_predict_model_field():
    r = client.post("/api/v1/predict", json=SAMPLE)
    assert r.json()["model"] == "RandomForest"

def test_predict_ab_divergence():
    """Flag if v1 and v2 diverge by more than 50 points — sanity check."""
    r = client.post("/api/v1/predict", json=SAMPLE)
    d = r.json()
    diff = abs(d["probability"] - d["probability_v2"])
    assert diff < 50, f"v1/v2 divergence too high: {diff:.1f}%"

@pytest.fixture
def prediction_stores(monkeypatch):
    from app.api import predict

    records, events = {}, []
    monkeypatch.setattr(predict, "cache_get", records.get)
    monkeypatch.setattr(predict, "cache_set", lambda k, v: records.update({k: dict(v)}))
    monkeypatch.setattr(predict, "log_prediction", lambda *args: events.append("log"))
    monkeypatch.setattr(predict, "_log_csv", lambda *_: events.append("csv"))
    return records, events


@pytest.mark.parametrize("source", ["rf", "ensemble"])
@pytest.mark.parametrize("matrix,classes", [
    ([[None, .75]], [0, 1]),
    ([[.55, .75]], [0, 1]),
    ([[.25, .75], [.6, .4]], [0, 1]),
    ([[.1, .75, .15]], [0, 1]),
    ([[.25, .75]], [1, 0]),
    ([[-.000001, 1.000001]], [0, 1]),
])
def test_bad_distribution_never_reaches_a_shared_store(monkeypatch, prediction_stores, source, matrix, classes):
    from app import main
    from dataclasses import replace
    from types import SimpleNamespace

    broken = SimpleNamespace(classes_=classes, predict_proba=lambda _: matrix)
    if source == "rf":
        monkeypatch.setattr(main, "rf_model", broken)
        monkeypatch.setattr(main, "champion", replace(main.champion, model=broken))
    else:
        monkeypatch.setattr(main, "ensemble_model_v2", broken)
    response = client.post("/api/v1/predict", json=SAMPLE)
    assert response.status_code == 503
    assert response.headers["cache-control"] == "private, no-store"
    assert set(response.json()) == {"detail"}
    assert prediction_stores == ({}, [])


def test_one_prediction_uses_one_snapshot_and_a_reload_misses_the_cache(monkeypatch, prediction_stores):
    from app import main
    from dataclasses import replace
    from types import SimpleNamespace

    def snapshot(version, probability, threshold):
        model = SimpleNamespace(classes_=[0, 1], predict_proba=lambda _: [[1 - probability, probability]])
        source = replace(main.champion.source, source="seed", version=version)
        return replace(main.champion, model=model, best_threshold=threshold, source=source)

    def serve(snapshot):
        monkeypatch.setattr(main, "champion", snapshot)
        monkeypatch.setattr(main, "rf_model", snapshot.model)
        monkeypatch.setattr(main, "best_threshold", snapshot.best_threshold)

    one = snapshot("first", .75, .4)
    two = snapshot("second", .6, .9)
    serve(one)
    original = main.make_features

    def reload(*args, **kwargs):
        frame = original(*args, **kwargs)
        serve(two)
        return frame

    monkeypatch.setattr(main, "make_features", reload)
    first = client.post("/api/v1/predict", json=SAMPLE).json()
    assert (first["probability"], first["threshold"], first["prediction"]) == (75, .4, 1)
    assert first["model_identity"] == "seed:first"
    second = client.post("/api/v1/predict", json=SAMPLE).json()
    assert (second["probability"], second["threshold"], second["prediction"]) == (60, .9, 0)
    assert second["model_identity"] == "seed:second"
    again = client.post("/api/v1/predict", json=SAMPLE)
    assert again.json() == {**second, "cached": True}
    assert again.headers["cache-control"] == "private, no-store"
    records, events = prediction_stores
    assert len(records) == 2 and events == ["log", "csv"] * 2
    assert all("cached" not in entry for entry in records.values())


@pytest.mark.parametrize("missing", ["model", "scaler", "threshold"])
def test_unusable_snapshot_cannot_be_hidden_by_cached_success(monkeypatch, prediction_stores, missing):
    from app import main
    from dataclasses import replace

    assert client.post("/api/v1/predict", json=SAMPLE).status_code == 200
    invalid = {"best_threshold": float("nan")} if missing == "threshold" else {missing: None}
    monkeypatch.setattr(main, "champion", replace(main.champion, **invalid))
    assert client.post("/api/v1/predict", json=SAMPLE).status_code == 503
    assert prediction_stores[1] == ["log", "csv"]


def test_fallback_is_identified_and_legacy_band_is_not_inferred_uncertainty(monkeypatch, prediction_stores):
    from app import main

    assert client.post("/api/v1/predict", json=SAMPLE).status_code == 200
    monkeypatch.setattr(main, "ensemble_model_v2", None)
    response = client.post("/api/v1/predict", json=SAMPLE)
    body = response.json()
    assert response.status_code == 200
    assert body["probability_v2_source"] == "rf_fallback"
    assert body["probability_v2"] == body["probability"]
    assert body["confidence_interval_method"] == "fixed_margin_5pp"
    assert body["outcome_validated"] is False
    assert len(body["confidence_interval"]) == 2
