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


def test_explanation_keeps_the_model_and_scaler_captured_before_reload(monkeypatch):
    from app import main

    baseline = client.post("/api/v1/evaluate", json=PROJECT)
    assert baseline.status_code == 200, baseline.text
    assessed = baseline.json()
    model_identity = assessed["model_identity"]
    assert model_identity != "unknown"

    captured = main.champion
    original = main.make_features
    scalers = []

    def change_model_after_features(*args, **kwargs):
        scalers.append(kwargs.get("feature_scaler"))
        features = original(*args, **kwargs)
        # A reload after feature extraction must not replace the forest used
        # for SHAP or change the provenance reported by the endpoint.
        monkeypatch.setattr(main, "rf_model", object())
        monkeypatch.setattr(main, "scaler", object())
        monkeypatch.setattr(main, "champion", None)
        return features

    monkeypatch.setattr(main, "make_features", change_model_after_features)
    explanation = client.post("/api/v1/predict/explain", json=PROJECT)
    assert explanation.status_code == 200, explanation.text
    assert scalers == [captured.scaler]
    assert explanation.json()["model_identity"] == model_identity
    assert explanation.json()["probability"] == assessed["success_probability"]


def test_explain_waterfall():
    r = client.post("/api/v1/predict/explain/waterfall", json=PROJECT)
    assert r.status_code == 200, r.text

def test_explain_beeswarm():
    r = client.get("/api/v1/explain/beeswarm")
    assert r.status_code == 200, r.text


EXPLAIN = "/api/v1/predict/explain"
WATERFALL = EXPLAIN + "/waterfall"
LEGACY_SHAP = "/api/v1/shap"


@pytest.mark.parametrize("path", [EXPLAIN, WATERFALL, LEGACY_SHAP])
@pytest.mark.parametrize("body", [
    {"project": PROJECT}, {**PROJECT, "budget_usd": 12345},
    {**PROJECT, "co2_reduction": False}, {**PROJECT, "budget": "PRIVATE"},
    {**PROJECT, "country": "France"}, {**PROJECT, "population_density": 1},
    {"budget": 12345},
])
def test_bad_project_never_reaches_explainer(path, body, monkeypatch):
    from app import main

    calls = []
    monkeypatch.setattr(main, "make_features", lambda *a, **k: calls.append(1))
    response = TestClient(app, raise_server_exceptions=False).post(path, json=body)
    assert response.status_code == 422 and not calls
    assert "PRIVATE" not in response.text and "Explain Test" not in response.text
    assert response.headers["cache-control"] == "private, no-store"


@pytest.mark.parametrize("path", [EXPLAIN, WATERFALL, LEGACY_SHAP])
@pytest.mark.parametrize("missing", ["champion", "scaler", "model"])
def test_explanation_requires_a_whole_model(path, missing, monkeypatch, tmp_path):
    from dataclasses import replace
    from app import main

    monkeypatch.setenv("SORA_DATA_DIR", str(tmp_path))
    current = None if missing == "champion" else replace(main.champion, **{missing: None})
    monkeypatch.setattr(main, "champion", current)
    response = TestClient(app, raise_server_exceptions=False).post(path, json=PROJECT)
    assert response.status_code == 503
    assert response.headers["cache-control"] == "private, no-store"
    assert not list(tmp_path.rglob("*.png"))


@pytest.mark.parametrize("path", [EXPLAIN, WATERFALL])
@pytest.mark.parametrize("fault", [
    "short", "extra", "outputs", "batch", "nan", "wrong_sum", "bad_base", "broken",
    "bad_probability", "missing_class", "wrong_features", "nonfinite_input",
])
def test_unverifiable_explanations_never_reach_the_chart(path, fault, monkeypatch, tmp_path):
    import numpy as np
    from app import main
    from app.api import explain

    monkeypatch.setenv("SORA_DATA_DIR", str(tmp_path))
    original = main.make_features

    def features(*args, **kwargs):
        frame = original(*args, **kwargs)
        if fault == "wrong_features":
            return frame.rename(columns={"quarter": "year"})
        if fault == "nonfinite_input":
            frame.iloc[0, 0] = np.inf
        return frame

    class Invalid:
        expected_value = [0.5, 1.1 if fault == "bad_base" else 0.5]

        def shap_values(self, frame):
            if fault == "broken":
                raise ValueError("PRIVATE")
            n = len(frame.columns)
            shape = {"short": (1, 2), "extra": (1, n + 1), "outputs": (1, n, 3),
                     "batch": (2, n)}.get(fault, (1, n))
            values = np.zeros(shape)
            if fault == "nan":
                values[0, 0] = np.nan
            if fault == "wrong_sum":
                values[0, 0] = 0.1
            if fault == "bad_base":
                values[0, 0] = -0.6
            return values

    proba = {"bad_probability": [[0.7, 0.5]], "missing_class": [[0.5]]}.get(fault, [[0.5, 0.5]])
    monkeypatch.setattr(main, "make_features", features)
    monkeypatch.setattr(main.champion.model, "predict_proba", lambda frame: np.array(proba))
    monkeypatch.setattr(explain.shap, "TreeExplainer", lambda model: Invalid())
    response = TestClient(app, raise_server_exceptions=False).post(path, json=PROJECT)
    assert response.status_code == 503 and "PRIVATE" not in response.text
    assert response.headers["cache-control"] == "private, no-store"
    assert not list(tmp_path.rglob("*.png"))


def test_explanation_of_zero_reduction_reconciles_using_both_spellings():
    from app import main

    long = dict(budget_usd=12345.25, co2_reduction_tons_per_year=0, social_impact_score=9,
                project_duration_months=36, country="France")
    short = dict(budget=12345.25, co2_reduction=0, social_impact=9, duration_months=36, region="France")
    response = client.post(EXPLAIN, json=long)
    assert response.status_code == 200
    assert response.headers["cache-control"] == "private, no-store"
    data = response.json()
    assert data == client.post(EXPLAIN, json=short).json()
    assert sorted(row["feature"] for row in data["explanation"]) == sorted(main.FEATURE_COLS)
    total = data["base_value"] + sum(row["shap_value"] for row in data["explanation"])
    assert total * 100 == pytest.approx(data["probability"], abs=0.0056)
    assert data["probability"] == client.post("/api/v1/evaluate", json=long).json()["success_probability"]


def test_waterfall_uses_the_same_contributions_even_across_reload(monkeypatch, tmp_path):
    from app import main
    from app.api import explain

    monkeypatch.setenv("SORA_DATA_DIR", str(tmp_path))
    expected = client.post(EXPLAIN, json=PROJECT).json()
    original = main.make_features
    captured = main.champion
    plotted = []

    def reload_after_features(project, *, feature_scaler):
        assert feature_scaler is captured.scaler
        features = original(project, feature_scaler=feature_scaler)
        monkeypatch.setattr(main, "rf_model", object())
        monkeypatch.setattr(main, "champion", None)
        return features

    monkeypatch.setattr(main, "make_features", reload_after_features)
    monkeypatch.setattr(explain.shap.plots, "waterfall", lambda row, **kw: plotted.append(row))
    response = client.post(WATERFALL, json=PROJECT)
    assert response.status_code == 200 and response.content.startswith(b"\x89PNG")
    assert response.headers["cache-control"] == "private, no-store"
    row, = plotted
    assert row.base_values == pytest.approx(expected["base_value"], abs=0.00000051)
    assert dict(zip(row.feature_names, row.values)) == pytest.approx(
        {x["feature"]: x["shap_value"] for x in expected["explanation"]}, abs=0.00000051)


@pytest.mark.parametrize("layout", ["old_classes", "matrix", "vector", "single_output", "new_classes"])
def test_supported_shap_layouts_and_zero_impact(layout, monkeypatch):
    import numpy as np
    from app import main
    from app.api import explain

    effects = np.zeros((1, len(main.FEATURE_COLS)))
    if layout != "vector":
        effects[0, 0] = 0.125
    raw = {"old_classes": [-effects, effects], "new_classes": np.stack([-effects, effects], axis=-1),
           "matrix": effects, "vector": effects[0], "single_output": effects[:, :, None]}[layout]

    class Tree:
        expected_value = [0.625, 0.375] if layout.endswith("classes") else 0.375

        def shap_values(self, frame):
            return raw

    prob = 0.375 + float(effects.sum())
    monkeypatch.setattr(main.champion.model, "predict_proba", lambda frame: [[1 - prob, prob]])
    monkeypatch.setattr(explain.shap, "TreeExplainer", lambda model: Tree())
    response = client.post(EXPLAIN, json=PROJECT)
    assert response.status_code == 200
    rows = response.json()["explanation"]
    assert rows[0]["feature"] == "budget" and rows[0]["shap_value"] == effects[0, 0]
    assert all(row["impact"] == "low" for row in rows if row["shap_value"] == 0)


def test_anonymous_png_is_reusable_only_for_the_same_model(monkeypatch, tmp_path):
    from app import main
    from app.api import explain

    monkeypatch.setenv("SORA_DATA_DIR", str(tmp_path))
    renders = []
    monkeypatch.setattr(explain.shap.plots, "waterfall", lambda *a, **k: renders.append(1))
    first = client.post(WATERFALL, json=PROJECT)
    assert first.status_code == 200
    cached = client.post(WATERFALL, json=PROJECT)
    assert cached.content == first.content and len(renders) == 1
    assert cached.headers["cache-control"] == "private, no-store"
    monkeypatch.setattr(main, "model_identity", lambda *args: "active:changed")
    assert client.post(WATERFALL, json=PROJECT).status_code == 200
    assert len(renders) == 2


def test_plot_failure_keeps_private_inputs_out_of_response_and_cache(monkeypatch, tmp_path):
    from app.api import explain

    def broken(*args, **kwargs):
        raise RuntimeError("PRIVATE")

    monkeypatch.setenv("SORA_DATA_DIR", str(tmp_path))
    monkeypatch.setattr(explain.shap.plots, "waterfall", broken)
    response = client.post(WATERFALL, json=PROJECT)
    assert response.status_code == 503 and "PRIVATE" not in response.text
    assert response.headers["cache-control"] == "private, no-store"
    assert not list(tmp_path.rglob("*.png"))


def test_compact_shap_keeps_the_forest_order_and_matches_the_detailed_answer():
    from app import main

    body = dict(project_name="Synthetic", country="France", budget_usd=12345.25,
                co2_reduction_tons_per_year=0, social_impact_score=9, project_duration_months=36)
    compact = client.post(LEGACY_SHAP, json=body)
    detail = client.post(EXPLAIN, json=body)
    assert compact.status_code == detail.status_code == 200
    assert compact.headers["cache-control"] == "private, no-store"
    data = compact.json()
    assert set(data) == {"feature_names", "shap_values"}
    assert data["feature_names"] == main.FEATURE_COLS
    expected = {row["feature"]: row["shap_value"] for row in detail.json()["explanation"]}
    assert [round(v, 6) for v in data["shap_values"]] == [expected[k] for k in main.FEATURE_COLS]
    assert (detail.json()["base_value"] + sum(data["shap_values"])) * 100 == pytest.approx(
        detail.json()["probability"], abs=0.0051)


@pytest.mark.parametrize("fault", ["short", "wrong_sum", "nan", "wrong_model", "unavailable"])
def test_compact_shap_rejects_bad_or_detached_prebuilt_explainer(fault, monkeypatch):
    from app import main
    from types import SimpleNamespace
    import numpy as np

    original = main.explainer_shap
    calls = []
    features = main.make_features

    def counted(*args, **kwargs):
        calls.append(1)
        return features(*args, **kwargs)

    monkeypatch.setattr(main, "make_features", counted)
    if fault == "unavailable":
        monkeypatch.setattr(main, "explainer_shap", None)
    elif fault == "wrong_model":
        # A detached explainer can even have an identical expected value and sum.
        monkeypatch.setattr(main, "explainer_shap", SimpleNamespace(
            expected_value=original.expected_value, shap_values=original.shap_values))
    else:
        def broken(frame):
            values = np.zeros((1, 2 if fault == "short" else 9))
            if fault == "wrong_sum":
                values[0, 0] = 0.9
            if fault == "nan":
                values[0, 1] = np.nan
            return values
        monkeypatch.setattr(original, "shap_values", broken)

    r = TestClient(app, raise_server_exceptions=False).post(LEGACY_SHAP, json=PROJECT)
    assert r.status_code == 503
    assert r.headers["cache-control"] == "private, no-store"
    assert len(calls) == (0 if fault in ("unavailable", "wrong_model") else 1)


def test_compact_shap_retains_snapshot_during_reload(monkeypatch):
    from app import main

    before = client.post(LEGACY_SHAP, json=PROJECT)
    assert before.status_code == 200
    features = main.make_features
    snapshot = main.champion
    seen = []

    def reload_after_scaling(data, *, feature_scaler):
        seen.append(feature_scaler)
        frame = features(data, feature_scaler=feature_scaler)
        monkeypatch.setattr(main, "champion", None)
        monkeypatch.setattr(main, "explainer_shap", None)
        return frame

    monkeypatch.setattr(main, "make_features", reload_after_scaling)
    after = TestClient(app, raise_server_exceptions=False).post(LEGACY_SHAP, json=PROJECT)
    assert after.status_code == 200 and after.json() == before.json()
    assert seen == [snapshot.scaler]
    assert client.post(LEGACY_SHAP, json=PROJECT).status_code == 503


def test_opt_in_waterfall_data_are_the_verified_model_inputs_and_effects(monkeypatch, tmp_path):
    from app.api import explain

    monkeypatch.setenv("SORA_DATA_DIR", str(tmp_path))
    monkeypatch.setattr(explain.shap.plots, "waterfall", lambda *a, **k: pytest.fail("unexpected PNG render"))
    expected = client.post(EXPLAIN, json=PROJECT).json()
    response = client.post(WATERFALL, json=PROJECT, headers={"accept": "application/vnd.sora.waterfall+json"})
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/vnd.sora.waterfall+json"
    assert response.headers["cache-control"] == "private, no-store"
    assert "accept" in response.headers["vary"].lower()
    assert not (tmp_path / "explanations").exists()
    data = response.json()
    assert data["model_identity"] == expected["model_identity"]
    assert round(data["probability"] * 100, 2) == expected["probability"]
    assert round(data["base_value"], 6) == expected["base_value"]
    rows = {r["name"]: r for r in data["features"]}
    assert len(rows) == len(data["features"]) == 9
    for feature in expected["all_features"]:
        row = rows[feature["name"]]
        assert round(row["shap_value"], 6) == feature["shap_value"]
        assert round(row["value"], 4) == feature["value"]
    assert data["base_value"] + sum(r["shap_value"] for r in rows.values()) == pytest.approx(
        data["probability"], abs=1e-7, rel=0,
    )
