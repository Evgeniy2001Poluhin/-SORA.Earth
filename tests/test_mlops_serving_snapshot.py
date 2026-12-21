from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import MagicMock

import numpy as np
import pytest


@pytest.fixture
def served(client, tmp_path, monkeypatch):
    from app import main
    from app.api import retrain
    from app.model_source import ModelSource

    # A different valid report beside the model files must never win over
    # the in-memory snapshot used for predictions.
    (tmp_path / "metrics.json").write_text('{"accuracy":0.97}')
    (tmp_path / "meta.json").write_text('{"retrained_at":"old"}')
    (tmp_path / "example.pkl").touch()
    monkeypatch.setattr(retrain, "MODELS_DIR", str(tmp_path))
    model = SimpleNamespace(feature_importances_=np.array([.25, .75]))
    current = replace(
        main.champion, model=model, best_threshold=.65,
        meta={"retrained_at": "new", "features": ["budget", "duration_months"]},
        metrics={"accuracy": .61},
        source=ModelSource(source="active", run_id="run-a", version="new"),
    )
    monkeypatch.setattr(main, "champion", current)
    monkeypatch.setattr(main, "rf_model", model)
    monkeypatch.setattr(main, "FEATURE_COLS", ["budget", "duration_months"])
    return current


def fetch(client, path):
    response = client.get("/api/v1/model/" + path)
    assert response.status_code == 200
    return response.json()


def test_cards_describe_the_same_serving_snapshot(client, served):
    metrics = fetch(client, "metrics")
    assert metrics["metrics"] == served.metrics
    assert metrics["meta"] == served.meta
    assert metrics["models_available"] == ["example.pkl"]
    status = fetch(client, "status")
    assert status["current_threshold"] == served.best_threshold
    assert status["meta"] == served.meta
    weights = fetch(client, "feature-importance")
    assert weights["features"] == [
        {"name": "duration_months", "importance": .75},
        {"name": "budget", "importance": .25},
    ]
    for result in (metrics, status, weights):
        assert result["model_version"] == "active:run-a"
        assert result["fell_back"] is False


def test_a_missing_metrics_report_does_not_borrow_disk_numbers(client, served):
    served.metrics = {}
    assert fetch(client, "metrics")["metrics"] == {}


def test_seed_fallback_never_exposes_internal_reason(client, served):
    from app.model_source import ModelSource
    served.source = ModelSource(source="seed", version="seed-a", fell_back=True, reason="PRIVATE")
    for path in ("metrics", "status", "feature-importance"):
        data = fetch(client, path)
        assert data["model_version"] == "seed:seed-a" and data["fell_back"] is True
        assert "PRIVATE" not in str(data)


@pytest.mark.parametrize("path", ["metrics", "status", "feature-importance"])
def test_reload_in_progress_cannot_mix_snapshots(client, served, monkeypatch, path):
    from app import main
    monkeypatch.setattr(main, "rf_model", SimpleNamespace(feature_importances_=np.array([.9, .1])))
    response = client.get("/api/v1/model/" + path)
    assert response.status_code == 503
    assert "model_version" not in response.json()
    assert response.headers["cache-control"] == "no-store"


def test_importance_must_correspond_to_the_same_ordered_columns(client, served):
    served.meta["features"].reverse()
    assert client.get("/api/v1/model/feature-importance").status_code == 503


@pytest.mark.parametrize("values", [[1.0], [.2, .5], [1.5, -.5], [0, 0]])
def test_no_truncated_or_impossible_importance_ranking(client, served, values):
    served.model.feature_importances_ = np.array(values)
    response = client.get("/api/v1/model/feature-importance")
    assert response.status_code == 503 and "features" not in response.json()


@pytest.mark.parametrize("bad", ["{", "null", "[]", '{"accuracy":NaN}'])
def test_bad_history_metrics_do_not_break_the_live_status(client, served, monkeypatch, bad):
    from app import database

    def row(version, raw):
        return SimpleNamespace(status="success", started_at=None, finished_at=None, duration_sec=None,
                               trigger_source="scheduled", model_version=version, metrics_json=raw)

    db = MagicMock()
    db.query.return_value.order_by.return_value.limit.return_value.all.return_value = [
        row("new", bad), row("old", '{"accuracy":0}')]
    monkeypatch.setattr(database, "SessionLocal", lambda: db)
    answer = fetch(client, "status")
    assert answer["retrain_history"][0]["metrics"] is None
    assert answer["retrain_history"][1]["metrics"] == {"accuracy": 0}
    db.close.assert_called_once()
