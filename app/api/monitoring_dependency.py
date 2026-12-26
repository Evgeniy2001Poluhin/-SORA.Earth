"""HTTP handling for unavailable monitoring dependencies."""
from functools import wraps

from fastapi.responses import JSONResponse
from redis.exceptions import RedisError


def redis_unavailable(handler):
    """Return a safe 503 when a monitoring GET cannot read Redis."""
    @wraps(handler)
    def wrapped(*args, **kwargs):
        try:
            return handler(*args, **kwargs)
        except RedisError:
            return JSONResponse(
                status_code=503,
                headers={"Cache-Control": "no-store"},
                content={"detail": "Monitoring data store is unavailable"},
            )

    return wrapped
