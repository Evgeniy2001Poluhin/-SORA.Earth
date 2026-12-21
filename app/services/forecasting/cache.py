"""Model caching layer to avoid retraining on every request."""

import hashlib
import time
import threading
import logging
from typing import Optional
from dataclasses import dataclass

import pandas as pd

from .base import BaseForecastModel

log = logging.getLogger(__name__)

DEFAULT_TTL = 300  # 5 minutes


@dataclass
class CacheEntry:
    model: BaseForecastModel
    data_hash: str
    fitted_at: float
    ttl: float


#: Which rows a cached model may have been fitted on. Part of every key, so a
#: model fitted by a loader that read every evaluation -- before the series was
#: restricted to the public corpus -- can never be served as a fit of the
#: public series. Change it whenever the loader's row selection changes.
DATA_POLICY = "scope-public-v1"


def series_fingerprint(df: pd.DataFrame, country: Optional[str] = None) -> tuple:
    """Identify the inputs to a fit, including the country for external regressors.

    Row count, first and last `ds`, and a SHA-256 over the column names, the row
    order and every value of `ds`, `y` and `is_observed` (when present). The
    digest is what makes the key exact: two frames of the same length and the
    same endpoints but a different value in the middle are different series.
    """
    digest = hashlib.sha256()
    digest.update(repr(country).encode())
    digest.update(repr(tuple(str(c) for c in df.columns)).encode())
    if len(df) == 0:
        return (0, None, None, digest.hexdigest())
    ds = pd.to_datetime(df["ds"]).to_numpy(dtype="datetime64[ns]").view("int64")
    digest.update(ds.tobytes())
    digest.update(df["y"].to_numpy(dtype="float64").tobytes())
    if "is_observed" in df.columns:
        digest.update(df["is_observed"].astype(bool).to_numpy().tobytes())
    return (len(df), int(ds[0]), int(ds[-1]), digest.hexdigest())


class ForecastModelCache:
    """Thread-safe LRU cache for fitted forecast models.

    Avoids retraining when the same data is requested within the TTL window.
    The key includes model, metric, country and the full series. If data changes, cache misses
    and the model is retrained.
    """

    def __init__(self, max_entries: int = 16, default_ttl: float = DEFAULT_TTL):
        self._cache: dict[str, CacheEntry] = {}
        self._lock = threading.Lock()
        self._max_entries = max_entries
        self._default_ttl = default_ttl

    def _cache_key(self, model_name: str, metric: str, data_hash: str) -> str:
        return f"{DATA_POLICY}:{model_name}:{metric}:{data_hash}"

    def get_fitted_model(
        self, model_name: str, metric: str, df: pd.DataFrame, *, country: Optional[str] = None
    ) -> Optional[BaseForecastModel]:
        """Return cached fitted model if available and not expired."""
        data_hash = series_fingerprint(df, country)[-1]
        key = self._cache_key(model_name, metric, data_hash)

        with self._lock:
            entry = self._cache.get(key)
            if entry is None:
                return None
            if time.time() - entry.fitted_at > entry.ttl:
                del self._cache[key]
                log.debug(f"Cache expired: {key}")
                return None
            log.info(f"Cache hit: {key}")
            return entry.model

    def store_fitted_model(
        self, model_name: str, metric: str, df: pd.DataFrame,
        model: BaseForecastModel, ttl: Optional[float] = None, *, country: Optional[str] = None
    ) -> None:
        """Store a fitted model in cache."""
        data_hash = series_fingerprint(df, country)[-1]
        key = self._cache_key(model_name, metric, data_hash)

        with self._lock:
            if len(self._cache) >= self._max_entries:
                oldest_key = min(self._cache, key=lambda k: self._cache[k].fitted_at)
                del self._cache[oldest_key]
                log.debug(f"Cache evicted: {oldest_key}")

            self._cache[key] = CacheEntry(
                model=model,
                data_hash=data_hash,
                fitted_at=time.time(),
                ttl=ttl or self._default_ttl
            )
            log.info(f"Cache stored: {key}")

    def invalidate(self, model_name: Optional[str] = None) -> int:
        """Clear cache entries. If model_name given, only that model's entries."""
        with self._lock:
            if model_name is None:
                count = len(self._cache)
                self._cache.clear()
            else:
                keys_to_remove = [k for k in self._cache
                                  if k.startswith(f"{DATA_POLICY}:{model_name}:")]
                for k in keys_to_remove:
                    del self._cache[k]
                count = len(keys_to_remove)
        log.info(f"Cache invalidated: {count} entries removed")
        return count

    @property
    def size(self) -> int:
        return len(self._cache)


# Global singleton
forecast_cache = ForecastModelCache()
