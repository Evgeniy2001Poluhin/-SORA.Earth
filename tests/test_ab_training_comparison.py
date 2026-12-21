"""An unavailable or tied candidate cannot win a training-sample comparison."""
import sys
from types import SimpleNamespace
from unittest.mock import Mock

import numpy as np
import pandas as pd
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import app
from app.api import ab_comparison as ab

PATH = "/api/v1/model/ab-comparison"


def predictor(reverse=False):
    p = np.tile([.1, .9] if not reverse else [.9, .1], 12)
    return SimpleNamespace(predict_proba=Mock(return_value=np.column_stack([1 - p, p])))


@pytest.fixture
def setup_ab(monkeypatch, tmp_path):
    pd.DataFrame({
        "budget": range(10000, 10024), "co2_reduction": 500, "social_impact": 80,
        "duration_months": 24, "category": "Solar Energy", "region": "Europe",
        "success": [0, 1] * 12, "source": "synthetic",
    }).to_csv(tmp_path / "projects.csv", index=False)
    current = SimpleNamespace(model=predictor(), scaler=object(), best_threshold=.6,
                              source=SimpleNamespace(source="seed"))
    runtime = SimpleNamespace(
        champion=current, rf_model=predictor(True), best_threshold=.9, ensemble_model_v2=None, scaler_v2=object(),
        make_features=lambda row, **kw: pd.DataFrame([[row.budget]]),
        make_features_v2=lambda *args: pd.DataFrame([[1]]),
    )
    api = FastAPI()
    api.include_router(ab.router, prefix="/api/v1")
    with monkeypatch.context() as patch:
        patch.setitem(sys.modules, "app.main", runtime)
        patch.setattr(app, "main", runtime, raising=False)
        patch.setattr(ab, "data_dir", lambda: str(tmp_path))
        patch.setattr(ab, "seed_dir", lambda: str(tmp_path))
        with TestClient(api, raise_server_exceptions=False) as client:
            yield client, runtime


def test_single_model_cannot_win_and_no_copies_are_counted(setup_ab):
    client, runtime = setup_ab
    response = client.get(PATH)
    assert response.status_code == 200
    data = response.json()
    assert list(data["models"]) == ["rf_v1"]
    assert data["models"]["rf_v1"]["threshold"] == .6
    assert data["models"]["rf_v1"]["accuracy"] == 1
    assert data["winner"] is None
    assert data["evaluation_scope"] == "training-sample"
    assert data["unavailable_models"] == ["stacking_v2", "rf_v1_calibrated"]
    assert data["synthetic_samples"] == 24
    assert response.headers["cache-control"] == "private, no-store"
    runtime.rf_model.predict_proba.assert_not_called()


def test_single_model_plot_shows_only_the_actual_series(setup_ab, monkeypatch):
    from matplotlib.figure import Figure
    client, _ = setup_ab
    seen = {}
    original = Figure.savefig

    def inspect(fig, *args, **kwargs):
        seen["legends"] = [t.get_text() for t in fig.axes[0].get_legend().get_texts()]
        seen["text"] = " ".join(t.get_text() for t in fig.texts).lower()
        return original(fig, *args, **kwargs)

    monkeypatch.setattr(Figure, "savefig", inspect)
    response = client.get(PATH + "/plot")
    assert response.status_code == 200 and response.content.startswith(b"\x89PNG")
    assert seen["legends"] == ["RF v1"]
    assert all(t in seen["text"] for t in ("training sample", "synthetic", "unavailable"))
    assert response.headers["X-Unavailable-Models"] == "stacking_v2, rf_v1_calibrated"
    assert response.headers["X-Evaluation-Scope"] == "training-sample"
    assert response.headers["X-Synthetic-Samples"] == "24"
    assert response.headers["cache-control"] == "private, no-store"


@pytest.mark.parametrize("reverse, expected", [(False, None), (True, "rf_v1")])
def test_base_is_the_actual_estimator_and_ties_are_explicit(setup_ab, reverse, expected):
    client, runtime = setup_ab
    base = predictor(reverse)
    wrapper = predictor(not reverse)
    wrapper.calibrated_classifiers_ = [SimpleNamespace(estimator=base)]
    runtime.ensemble_model_v2 = wrapper
    response = client.get(PATH)
    assert response.status_code == 200
    data = response.json()
    assert set(data["models"]) == {"rf_v1", "stacking_v2"}
    assert data["winner"] == expected
    assert data["winner_basis"] == "training_sample_auc_roc"
    assert data["models"]["stacking_v2"]["auc_roc"] == (0 if reverse else 1)
    base.predict_proba.assert_called_once()
    wrapper.predict_proba.assert_not_called()


def test_active_champion_cannot_borrow_a_seed_calibrator(setup_ab, tmp_path):
    client, runtime = setup_ab
    runtime.champion.source.source = "active"
    (tmp_path / "rf_model_cal.pkl").write_bytes(b"unrelated seed")
    data = client.get(PATH)
    assert data.status_code == 200
    assert "rf_v1_calibrated" not in data.json()["models"]


@pytest.mark.parametrize("suffix", ["", "/plot"])
@pytest.mark.parametrize("fault", ["threshold", "label", "probability", "calibrator"])
def test_invalid_result_or_input_never_leaves_a_chart_or_winner(setup_ab, tmp_path, suffix, fault):
    client, runtime = setup_ab
    if fault == "threshold":
        runtime.champion.best_threshold = float("nan")
    elif fault == "label":
        path = tmp_path / "projects.csv"
        frame = pd.read_csv(path, dtype={"success": str})
        frame.loc[23, "success"] = "0.5"
        frame.to_csv(path, index=False)
    elif fault == "probability":
        runtime.champion.model.predict_proba.return_value[-1] = [.6, .9]
    else:
        (tmp_path / "rf_model_cal.pkl").write_bytes(b"bad")
    response = client.get(PATH + suffix)
    assert response.status_code == 503
    assert response.headers["cache-control"] == "private, no-store"
    assert set(response.json()) == {"detail"}
    assert "X-Metrics" not in response.headers
