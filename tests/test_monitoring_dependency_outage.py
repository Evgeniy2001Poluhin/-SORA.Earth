"""Redis outage responses for the three MLOps monitoring GET routes."""
import pytest
from redis.exceptions import ConnectionError as RedisConnectionError, TimeoutError as RedisTimeoutError

from app.api import drift_baseline, infra


@pytest.mark.parametrize("endpoint", ["drift", "drift/baseline", "health"])
@pytest.mark.parametrize("failure", [RedisConnectionError, RedisTimeoutError])
def test_monitoring_gets_return_safe_503_when_redis_is_unavailable(client, monkeypatch, endpoint, failure):
    def unavailable(*args, **kwargs):
        raise failure("private redis connection details")

    monkeypatch.setattr(infra.drift_detector, "check_drift", unavailable)
    monkeypatch.setattr(drift_baseline.drift_detector, "get_baseline", unavailable)
    response = client.get("/api/v1/mlops/" + endpoint)
    assert response.status_code == 503
    assert response.headers["Cache-Control"] == "no-store"
    assert response.json() == {"detail": "Monitoring data store is unavailable"}


def test_incomplete_baseline_read_does_not_invent_zero_counts(client, monkeypatch):
    def timeout():
        raise RedisTimeoutError("timeout after reading baseline")

    monkeypatch.setattr(drift_baseline.drift_detector, "get_baseline", lambda: {"budget_mean": 10})
    monkeypatch.setattr(drift_baseline.drift_detector, "get_baseline_n", timeout)
    response = client.get("/api/v1/mlops/drift/baseline")
    assert response.status_code == 503
    assert "observations" not in response.json()


def test_monitoring_gets_keep_healthy_results(client, monkeypatch):
    monkeypatch.setattr(infra.drift_detector, "check_drift", lambda: {
        "status": "stable", "observations": 12, "drift_detected": False,
    })
    monkeypatch.setattr(drift_baseline.drift_detector, "get_baseline", lambda: {"budget_mean": 10})
    monkeypatch.setattr(drift_baseline.drift_detector, "get_baseline_n", lambda: 12)
    monkeypatch.setattr(drift_baseline.drift_detector, "count", lambda: 12)
    monkeypatch.setattr("app.api.system._check_models", lambda: {"status": "healthy"})

    drift = client.get("/api/v1/mlops/drift")
    baseline = client.get("/api/v1/mlops/drift/baseline")
    health = client.get("/api/v1/mlops/health")

    assert drift.status_code == 200 and drift.json()["status"] == "stable"
    assert baseline.status_code == 200 and baseline.json()["n_samples"] == 12
    assert health.status_code == 200 and health.json()["observations_tracked"] == 12
