"""System health and readiness endpoints."""
from contextlib import closing
import time, os, platform
from fastapi import APIRouter, status
from fastapi.responses import JSONResponse
from sqlalchemy import text

router = APIRouter(tags=["system"])
START_TIME = time.time()
VERSION = "2.0.0"

def _check_models():
    try:
        from app.main import rf_model, xgb_model, nn_model
        # The neural network is optional and reported, not required (#320). It
        # was required here while an unloaded one counted as present; requiring
        # it honestly would take readiness down wherever the weights are absent.
        # XGBoost is loaded but not used in blends (FINDING-9: returns constant),
        # so it no longer affects health status.
        ok = rf_model is not None
        return {
            "status": "healthy" if ok else "degraded",
            "loaded": ok,
            "neural_network_loaded": nn_model is not None,
            "xgboost_loaded": xgb_model is not None,
        }
    except Exception:
        return {"status": "unhealthy", "error": "models_check_failed"}

def _check_db():
    try:
        from app.database import SessionLocal
        with closing(SessionLocal()) as db:
            db.execute(text("SELECT 1"))
        return {"status": "healthy"}
    except Exception:
        return {"status": "degraded", "error": "database_check_failed"}

def _check_external_data():
    try:
        from app.external_data import get_refresh_status
        count = get_refresh_status().get("static_countries", 0)
        return {"status": "healthy" if count >= 20 else "degraded", "countries_loaded": count}
    except Exception:
        return {"status": "unhealthy", "error": "external_data_check_failed"}

def _model_provenance():
    """Where the serving model came from (#191).

    Reported because a seed model answering looks exactly like a promoted one
    answering, and the difference is the content of every retrain since. Never a
    path: /health is reachable without authentication and the host's filesystem
    layout is not something an unauthenticated response should publish.
    """
    try:
        from app.main import model_source
        from app.model_loader import health_fields
        return health_fields(model_source)
    except Exception as exc:
        return {"source": "unknown", "error": type(exc).__name__}


@router.get("/health", summary="Full health check")
async def health_check():
    checks = {
        "models": _check_models(),
        "database": _check_db(),
        "external_data": _check_external_data(),
    }
    # HTTP liveness stays 200 for degraded components. The health verdict
    # follows the same stricter rule as the public component summary.
    healthy = all(c.get("status") == "healthy" for c in checks.values())
    available = all(c.get("status") in ("healthy", "degraded") for c in checks.values())
    return JSONResponse(
        content={
            "status": "healthy" if healthy else "degraded",
            "version": VERSION,
            "uptime_seconds": round(time.time() - START_TIME),
            "python": platform.python_version(),
            # Beside `checks`, not inside it: provenance is information, not a
            # verdict, and it carries no `status`. The readiness computation
            # below reads `c["status"]` from every entry in `checks`, so putting
            # it there would raise KeyError on every /health call.
            "model_provenance": _model_provenance(),
            "checks": checks,
        },
        status_code=200 if available else 503,
        headers={"Cache-Control": "no-store"},
    )

@router.get("/ready", summary="Readiness probe")
async def readiness():
    m = _check_models()
    if m["status"] != "healthy":
        return JSONResponse({"status": "not_ready", "reason": m}, status_code=503)
    return {"status": "ready", "version": VERSION}

@router.get("/ping", include_in_schema=False)
async def ping():
    return {"pong": True}
