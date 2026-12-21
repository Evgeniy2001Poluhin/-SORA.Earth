# tests/test_system.py
import pytest
from unittest.mock import patch, MagicMock
from app.api.system import _check_models, _check_db, _check_external_data
from app.api import system
from app.services import status_service

def test_check_models_degraded():
    mock_main = MagicMock(rf_model=None, xgb_model=None, nn_model=None, DB_PATH="/tmp/db.sqlite")
    with patch.dict("sys.modules", {"app.main": mock_main}):
        result = _check_models()
    assert result["status"] == "degraded"

def test_check_models_unhealthy():
    with patch("builtins.__import__", side_effect=Exception("import fail")):
        result = _check_models()
    assert result["status"] == "unhealthy"

def test_check_db_degraded():
    with patch("app.database.SessionLocal", return_value=MagicMock(execute=MagicMock(side_effect=Exception("DB down")))):
        result = _check_db()
    assert result["status"] == "degraded"

def test_check_external_data_degraded():
    with patch("app.external_data.get_refresh_status", return_value={"static_countries": 5}):
        result = _check_external_data()
    assert result["status"] == "degraded"
    assert result["countries_loaded"] == 5

def test_check_external_data_unhealthy():
    with patch("app.external_data.get_refresh_status", side_effect=Exception("timeout")):
        result = _check_external_data()
    assert result["status"] == "unhealthy"
from starlette.testclient import TestClient
from app.main import app as _app

_client = TestClient(_app)

def test_ping():
    r = _client.get("/api/v1/ping")
    assert r.status_code == 200
    assert r.json()["pong"] is True

def test_readiness_ok():
    r = _client.get("/api/v1/ready")
    # The models are loaded here: backend-tests checks out LFS and verifies
    # models/ before running, so a 503 would be a real failure, not the norm.
    assert r.status_code == 200, r.text

@pytest.mark.parametrize("target", ["models", "database", "external_data"])
@pytest.mark.parametrize("state,expected_http", [("healthy", 200), ("degraded", 200), ("unhealthy", 503)])
def test_health_agrees_with_public_checks(monkeypatch, target, state, expected_http):
    """Health is a component verdict, independent of the liveness HTTP code."""
    monkeypatch.setattr("app.scheduler.should_run_scheduler", lambda: False)
    for name, attr in (("models", "_check_models"), ("database", "_check_db"),
                       ("external_data", "_check_external_data")):
        def probe(name=name):
            return {"status": state if name == target else "healthy"}

        for module in (system, status_service):
            monkeypatch.setattr(module, attr, probe)

    response = _client.get("/api/v1/health")
    assert response.status_code == expected_http
    assert response.json()["checks"][target]["status"] == state
    assert response.json()["status"] == ("healthy" if state == "healthy" else "degraded")
    assert (status_service.status_summary()["overall"] == "operational") == (state == "healthy")


def test_failed_db_probe_always_closes_session():
    db = MagicMock()
    db.execute.side_effect = RuntimeError("synthetic-db-detail")
    with patch("app.database.SessionLocal", return_value=db):
        assert _check_db()["status"] == "degraded"
    db.close.assert_called_once_with()


def test_public_health_omits_internal_exception_details():
    db = MagicMock()
    db.execute.side_effect = RuntimeError("synthetic-db-detail")
    with patch("app.database.SessionLocal", return_value=db), patch(
        "app.external_data.get_refresh_status", side_effect=RuntimeError("synthetic-upstream-detail")
    ):
        response = _client.get("/api/v1/health")
    assert response.status_code == 503
    assert response.json()["checks"]["database"]["status"] == "degraded"
    assert response.json()["checks"]["external_data"]["status"] == "unhealthy"
    assert "synthetic-db-detail" not in response.text
    assert "synthetic-upstream-detail" not in response.text
    assert "no-store" in response.headers["cache-control"]
