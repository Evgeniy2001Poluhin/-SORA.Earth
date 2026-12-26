"""An unusable reference must leave the working baseline intact."""
import json
from unittest.mock import Mock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from redis.exceptions import ConnectionError as RedisConnectionError

from app.api import drift_baseline
from app.auth import require_admin


BASE = "/api/v1/mlops/drift/baseline"
FIT = BASE + "/fit"


@pytest.fixture
def local(tmp_path, monkeypatch):
    app = FastAPI()
    app.include_router(drift_baseline.router, prefix="/api/v1")
    app.dependency_overrides[require_admin] = lambda: {"role": "admin"}
    detector = drift_baseline.drift_detector
    stored = {detector._k_base: '{"budget_mean":100,"budget_std":10}', detector._k_n: 25}
    redis = Mock()
    redis.get.side_effect = stored.get
    redis.llen.return_value = 0
    redis.set.side_effect = stored.__setitem__
    redis.mset.side_effect = stored.update
    monkeypatch.setattr(detector, "_r", redis)
    monkeypatch.setattr(drift_baseline, "data_dir", lambda: str(tmp_path))
    return TestClient(app, raise_server_exceptions=False), tmp_path / "projects.csv", redis, stored


@pytest.mark.parametrize("csv", [
    "",
    "name\nfirst\nsecond\n",
    "budget\n",
    "budget\nNA\nNA\n",
    "budget\n7\nNA\n",
    "budget\nTrue\nFalse\n",
    "budget\n1\ninf\n",
    "budget,co2_reduction\n10,1\n20,inf\n",
    "budget,co2_reduction\n10,1\n20,unknown\n",
    "budget\n-1e308\n1e308\n",
    'budget\n"unclosed',
])
def test_bad_input_preserves_reference(local, csv):
    client, path, redis, stored = local
    before = stored.copy()
    path.write_text(csv)
    result = client.post(FIT)
    assert result.status_code == 422
    assert result.json()["reason_code"] == "invalid_baseline_data"
    assert str(path) not in result.text
    assert stored == before
    redis.mset.assert_not_called()
    redis.set.assert_not_called()


def test_fit_publishes_finite_statistics_and_sample_count_together(local):
    client, path, redis, stored = local
    path.write_text("budget,co2_reduction,other\n20,5,7\n40,5,8\n60,5,9\n")
    result = client.post(FIT, params={"csv_path": "ignored.csv"})
    assert result.status_code == 200
    assert result.json()["features"] == ["budget", "co2_reduction"]
    assert result.json()["n_samples"] == result.json()["samples"] == 3
    redis.mset.assert_called_once()
    redis.set.assert_not_called()
    assert json.loads(stored[drift_baseline.drift_detector._k_base]) == {
        "budget_mean": 40, "budget_std": 20,
        "co2_reduction_mean": 5, "co2_reduction_std": 1e-9,
    }
    status = client.get(BASE).json()
    assert status["exists"] and status["n_samples"] == 3 and status["feature_count"] == 2


def test_sample_count_excludes_rows_without_any_measurements(local):
    client, path, _, _ = local
    path.write_text("budget,other\n10,x\n,y\n30,z\n")
    result = client.post(FIT)
    assert result.status_code == 200
    assert result.json()["samples"] == result.json()["n_samples"] == 2
    assert client.get(BASE).json()["n_samples"] == 2


def test_missing_training_file_discloses_no_path(local):
    client, path, _, stored = local
    before = stored.copy()
    result = client.post(FIT)
    assert result.status_code == 404
    assert str(path.parent) not in result.text
    assert stored == before


def test_store_failure_is_not_a_success(local):
    client, path, redis, stored = local
    before = stored.copy()
    path.write_text("budget\n10\n30\n")
    redis.mset.side_effect = RedisConnectionError("private diagnostic")
    result = client.post(FIT)
    assert result.status_code == 503
    assert "private diagnostic" not in result.text
    assert stored == before


def test_fit_requires_admin_before_writing(local):
    client, path, redis, stored = local
    client.app.dependency_overrides.clear()
    path.write_text("budget\n10\n30\n")
    before = stored.copy()
    assert client.post(FIT).status_code in (401, 403)
    assert stored == before
    redis.mset.assert_not_called()
    redis.set.assert_not_called()
