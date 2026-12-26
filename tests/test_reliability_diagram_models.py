"""Model provenance regressions for the reliability diagram."""
import json
import sys
from types import SimpleNamespace

import numpy as np
import pandas as pd
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import app
from app.api import calibration


@pytest.fixture
def reliability_env(monkeypatch, tmp_path):
    rows = [
        {
            "budget": 10_000 + i * 100,
            "co2_reduction": 20 + i,
            "social_impact": 30 + i,
            "duration_months": 12 + i % 6,
            "category": "Solar Energy",
            "region": "Europe",
            "success": i % 2,
            "source": "synthetic" if i % 3 else "",
        }
        for i in range(24)
    ]
    pd.DataFrame(rows).to_csv(tmp_path / "projects.csv", index=False)

    class Model:
        def __init__(self, p):
            self.p = p
            self.calls = 0

        def predict_proba(self, features):
            self.calls += 1
            p = np.linspace(self.p - 0.1, self.p + 0.1, len(features))
            return np.column_stack((1 - p, p))

    champion = SimpleNamespace(model=Model(.61), scaler=object())
    runtime = SimpleNamespace(
        champion=champion,
        rf_model=Model(.11),
        ensemble_model_v2=None,
        scaler_v2=object(),
        make_features=lambda row, *, feature_scaler=None: pd.DataFrame([[row.budget]], columns=["budget"]),
        make_features_v2=lambda *_args: pd.DataFrame([[1]], columns=["v2"]),
    )
    with monkeypatch.context() as patch:
        patch.setitem(sys.modules, "app.main", runtime)
        patch.setattr(app, "main", runtime, raising=False)
        patch.setattr(calibration, "data_dir", lambda: str(tmp_path))
        patch.setattr(calibration, "models_dir", lambda: str(tmp_path))
        api = FastAPI()
        api.include_router(calibration.router, prefix="/api/v1")
        with TestClient(api, raise_server_exceptions=False) as client:
            yield client, runtime, Model


def test_missing_ensemble_reports_only_computed_rf_and_unavailable_models(reliability_env):
    client, runtime, _ = reliability_env
    response = client.get("/api/v1/model/reliability-diagram")

    assert response.status_code == 200
    metrics = json.loads(response.headers["X-Metrics"])
    assert list(metrics) == ["rf_v1"]
    assert response.headers["X-Unavailable-Models"].split(", ") == ["stacking_v2", "calibrated_v2"]
    assert response.headers["X-Samples"] == "24"
    assert response.headers["Cache-Control"] == "private, no-store"
    assert response.headers["X-Evaluation-Scope"] == "training-sample"
    assert runtime.champion.model.calls == 1
    assert runtime.rf_model.calls == 0


def test_calibrated_wrapper_uses_its_base_and_does_not_reload(reliability_env, monkeypatch, tmp_path):
    client, runtime, Model = reliability_env
    base = Model(.43)
    calibrated = Model(.67)
    calibrated.calibrated_classifiers_ = [SimpleNamespace(estimator=base)]
    runtime.ensemble_model_v2 = calibrated
    (tmp_path / "ensemble_model_v2_cal.pkl").write_bytes(b"unused sentinel")
    loads = []
    monkeypatch.setattr(calibration, "pickle", SimpleNamespace(load=lambda stream: loads.append(stream.name) or Model(.11)))

    response = client.get("/api/v1/model/reliability-diagram")

    assert response.status_code == 200
    metrics = json.loads(response.headers["X-Metrics"])
    assert set(metrics) == {"rf_v1", "stacking_v2", "calibrated_v2"}
    assert metrics["stacking_v2"]["brier_score"] != metrics["calibrated_v2"]["brier_score"]
    assert "X-Unavailable-Models" not in response.headers
    assert not loads
    assert base.calls == calibrated.calls == runtime.champion.model.calls == 1



def test_genuinely_equal_predictions_keep_their_own_series(reliability_env):
    client, runtime, Model = reliability_env
    runtime.ensemble_model_v2 = Model(.61)
    response = client.get("/api/v1/model/reliability-diagram")
    assert response.status_code == 200
    metrics = json.loads(response.headers["X-Metrics"])
    assert set(metrics) == {"rf_v1", "stacking_v2"}
    assert metrics["rf_v1"] == metrics["stacking_v2"]
    assert response.headers["X-Unavailable-Models"] == "calibrated_v2"
    assert runtime.champion.model.calls == runtime.ensemble_model_v2.calls == 1

def test_both_legends_and_sample_scope_match_the_response(monkeypatch, reliability_env):
    from matplotlib.figure import Figure

    client, _, _ = reliability_env
    observed = {}
    original = Figure.savefig

    def inspect(fig, *args, **kwargs):
        observed["legends"] = [[text.get_text() for text in ax.get_legend().get_texts()] for ax in fig.axes]
        observed["text"] = " ".join(text.get_text() for text in fig.texts)
        return original(fig, *args, **kwargs)

    monkeypatch.setattr(Figure, "savefig", inspect)
    response = client.get("/api/v1/model/reliability-diagram")
    assert response.status_code == 200
    assert response.content.startswith(b"\x89PNG")
    assert observed["legends"] == [["RF v1", "Perfect calibration"], ["RF v1"]]
    note = observed["text"].lower()
    assert "training sample" in note and "synthetic" in note and "16" in note
    assert "unavailable" in note and "calibrated" in note
    assert response.headers["X-Synthetic-Samples"] == "16"


def test_invalid_features_discard_the_whole_chart(reliability_env):
    client, runtime, _ = reliability_env
    runtime.make_features = lambda *a, **k: pd.DataFrame([[float("inf")]])
    response = client.get("/api/v1/model/reliability-diagram")
    assert response.status_code == 503
    assert "X-Metrics" not in response.headers
    assert runtime.champion.model.calls == 0

def test_no_rf_transform_as_a_substitute_for_v2(reliability_env):
    client, runtime, Model = reliability_env
    runtime.ensemble_model_v2 = Model(.5)
    runtime.scaler_v2 = None
    response = client.get("/api/v1/model/reliability-diagram")
    assert response.status_code == 503
    assert runtime.ensemble_model_v2.calls == 0


def test_reloading_during_the_first_row_does_not_change_models_or_scaler(reliability_env):
    client, runtime, Model = reliability_env
    initial = runtime.champion
    ensemble = Model(.44)
    runtime.ensemble_model_v2 = ensemble
    scalers = []

    def make(row, *, feature_scaler):
        scalers.append(feature_scaler)
        runtime.champion = SimpleNamespace(model=Model(.3), scaler=object())
        runtime.ensemble_model_v2 = None
        return [[row.budget]]

    runtime.make_features = make
    response = client.get("/api/v1/model/reliability-diagram")
    assert response.status_code == 200
    assert scalers == [initial.scaler] * 24
    assert initial.model.calls == ensemble.calls == 1
    assert runtime.champion.model.calls == 0
