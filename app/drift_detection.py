"""Data drift detection using KS-test and PSI."""
import logging
import os
import json
import redis
import numpy as np
import pandas as pd
from scipy import stats
from datetime import datetime

logger = logging.getLogger(__name__)


def kolmogorov_smirnov_test(reference, current, alpha=0.05):
    """KS test for each feature. Returns drift info per feature."""
    results = {}
    for col in reference.columns:
        ref = reference[col].dropna().values
        cur = current[col].dropna().values
        if len(ref) < 5 or len(cur) < 5:
            results[col] = {"statistic": None, "p_value": None, "drift": False, "reason": "insufficient data"}
            continue
        stat, p_val = stats.ks_2samp(ref, cur)
        results[col] = {
            "statistic": round(float(stat), 4),
            "p_value": round(float(p_val), 6),
            "drift": p_val < alpha,
            "severity": "high" if p_val < 0.001 else "medium" if p_val < alpha else "none",
        }
    return results


def population_stability_index(reference, current, bins=10):
    """PSI for each feature. PSI > 0.2 = significant drift."""
    results = {}
    for col in reference.columns:
        ref = reference[col].dropna().values
        cur = current[col].dropna().values
        if len(ref) < 10 or len(cur) < 10:
            results[col] = {"psi": None, "drift": False, "reason": "insufficient data"}
            continue

        breakpoints = np.percentile(ref, np.linspace(0, 100, bins + 1))
        breakpoints = np.unique(breakpoints)
        if len(breakpoints) < 3:
            breakpoints = np.linspace(ref.min() - 1, ref.max() + 1, bins + 1)

        ref_hist = np.histogram(ref, bins=breakpoints)[0] / len(ref)
        cur_hist = np.histogram(cur, bins=breakpoints)[0] / len(cur)

        ref_hist = np.clip(ref_hist, 1e-6, None)
        cur_hist = np.clip(cur_hist, 1e-6, None)

        psi = float(np.sum((cur_hist - ref_hist) * np.log(cur_hist / ref_hist)))
        results[col] = {
            "psi": round(psi, 4),
            "drift": psi > 0.2,
            "severity": "high" if psi > 0.25 else "medium" if psi > 0.1 else "none",
        }
    return results


def feature_statistics(df):
    """Basic stats for a feature set."""
    stats_dict = {}
    for col in df.columns:
        vals = df[col].dropna()
        if len(vals) == 0:
            stats_dict[col] = {
                "mean": None,
                "std": None,
                "min": None,
                "max": None,
                "median": None,
                "q25": None,
                "q75": None,
                "count": 0,
                "null_pct": round(float(df[col].isnull().mean() * 100), 2),
            }
            continue

        stats_dict[col] = {
            "mean": round(float(vals.mean()), 4),
            "std": round(float(vals.std()), 4) if len(vals) > 1 else 0.0,
            "min": round(float(vals.min()), 4),
            "max": round(float(vals.max()), 4),
            "median": round(float(vals.median()), 4),
            "q25": round(float(vals.quantile(0.25)), 4),
            "q75": round(float(vals.quantile(0.75)), 4),
            "count": int(len(vals)),
            "null_pct": round(float(df[col].isnull().mean() * 100), 2),
        }
    return stats_dict


def run_drift_analysis(reference_df, current_df, feature_cols=None):
    """Full drift analysis: KS + PSI + stats comparison."""
    if feature_cols is None:
        feature_cols = [
            c for c in reference_df.columns
            if c in current_df.columns and pd.api.types.is_numeric_dtype(reference_df[c])
        ]

    ref = reference_df[feature_cols].copy()
    cur = current_df[feature_cols].copy()

    ks = kolmogorov_smirnov_test(ref, cur)
    psi = population_stability_index(ref, cur)
    ref_stats = feature_statistics(ref)
    cur_stats = feature_statistics(cur)

    drifted_features = [
        f for f in feature_cols
        if ks.get(f, {}).get("drift") or psi.get(f, {}).get("drift")
    ]

    result = {
        "timestamp": datetime.utcnow().isoformat(),
        "reference_samples": len(ref),
        "current_samples": len(cur),
        "features_analyzed": feature_cols,
        "ks_test": ks,
        "psi": psi,
        "reference_stats": ref_stats,
        "current_stats": cur_stats,
        "drifted_features": drifted_features,
        "drift_detected": len(drifted_features) > 0,
        "drift_score": round(len(drifted_features) / max(len(feature_cols), 1), 2),
    }

    # MLflow drift event logging (Sprint 7 closure)
    try:
        if result.get("drift_detected"):
            from app.mlflow_tracking import log_drift_event as _lde
            _lde(result, baseline_id="run_drift_analysis")
            try:
                from app.services.alerts import dispatch_webhooks
                dispatch_webhooks("drift", result)
            except Exception:
                pass
    except Exception:
        pass

    return _sanitize(result)


class DriftDetector:
    """Simple observation collector for real-time drift tracking."""

    def __init__(self, window_size=100, min_samples=None, drift_threshold=2.0):
        self.window_size = int(window_size)
        self.min_samples = int(min_samples) if min_samples is not None else 10
        self.drift_threshold = float(drift_threshold)
        self._observations = []
        self._baseline = {}
        self._r = redis.from_url(os.environ.get("REDIS_URL", "redis://redis:6379/0"), decode_responses=True)
        self._k_base = "drift:baseline"
        self._k_obs = "drift:observations"
        self._k_n = "drift:baseline_n"

    def replace_baseline(self, baseline: dict, samples: int):
        """Publish the measurements and their row count in one Redis command."""
        self._r.mset({
            self._k_base: json.dumps(baseline, allow_nan=False),
            self._k_n: int(samples),
        })

    def set_baseline(self, baseline: dict):
        self._r.set(self._k_base, json.dumps(dict(baseline or {})))

    def set_baseline_n(self, n: int):
        self._r.set(self._k_n, int(n))

    def get_baseline_n(self):
        v = self._r.get(self._k_n)
        return int(v) if v else 0

    def get_baseline(self):
        raw = self._r.get(self._k_base)
        return json.loads(raw) if raw else {}

    def add_observation(self, features: dict):
        self._r.rpush(self._k_obs, json.dumps(features))
        self._r.ltrim(self._k_obs, -self.window_size, -1)

    @property
    def recent_data(self):
        return self.get_observations()

    def get_observations(self):
        return [json.loads(x) for x in self._r.lrange(self._k_obs, 0, -1)]

    def count(self):
        return self._r.llen(self._k_obs)

    def _baseline_drift_check(self):
        _obs = self.get_observations()
        _base = self.get_baseline()
        total = len(_obs)
        if total < self.min_samples:
            return {
                "status": "insufficient_data",
                "drift_detected": False,
                "drift_score": 0.0,
                "reason": "insufficient data",
                "observations": total,
                "required_min_samples": self.min_samples,
            }

        if not _base:
            return {
                "status": "no_baseline",
                "drift_detected": False,
                "drift_score": 0.0,
                "reason": "baseline not set",
                "observations": total,
            }

        current_df = pd.DataFrame(_obs)
        numeric_cols = [c for c in current_df.columns if pd.api.types.is_numeric_dtype(current_df[c])]
        feature_results = {}
        drifted = []

        for col in numeric_cols:
            mean_key = f"{col}_mean"
            std_key = f"{col}_std"
            if mean_key not in _base:
                continue

            current_mean = float(current_df[col].dropna().mean()) if current_df[col].dropna().size else None
            baseline_mean = float(_base[mean_key])
            baseline_std = float(_base.get(std_key, 0.0) or 0.0)

            if (current_mean is None or not np.isfinite(current_mean)
                    or not np.isfinite(baseline_mean) or not np.isfinite(baseline_std)):
                feature_results[col] = {
                    "drift": False,
                    "reason": "no numeric observations",
                }
                continue

            if baseline_std <= 0:
                z_score = abs(current_mean - baseline_mean)
            else:
                z_score = abs(current_mean - baseline_mean) / baseline_std

            drift = z_score >= self.drift_threshold
            if drift:
                drifted.append(col)

            drift_level = "HIGH" if z_score >= 3 else "MEDIUM" if drift else "LOW"

            feature_results[col] = {
                "baseline_mean": round(baseline_mean, 4),
                "baseline_std": round(baseline_std, 4),
                "current_mean": round(current_mean, 4),
                "z_score": round(float(z_score), 4),
                "drift": drift,
                "drift_level": drift_level,
                "severity": drift_level.lower(),
            }

        # Enough rows do not imply that any input can be compared with the
        # baseline. Reuse the unmeasured status consumed by health and alerts.
        if not any("z_score" in feature for feature in feature_results.values()):
            return {
                "status": "insufficient_data",
                "reason_code": "no_comparable_features",
                "reason": "no comparable numeric features",
                "observations": total,
                "drift_detected": False,
                "drift_score": 0.0,
            }

        if len(drifted) > 0:
            try:
                from app.mlflow_tracking import log_drift_event as _lde
                _lde({"drift_detected": True, "drift_score": round(len(drifted)/max(len(feature_results),1),2), "drifted_features": drifted, "features_analyzed": list(feature_results.keys()), "ks_test": {}, "current_samples": total, "reference_samples": self.get_baseline_n()}, baseline_id="baseline_zscore")
            except Exception as _e:
                logger.warning("base hook failed: %s", _e)
        recent_alerts = []
        if drifted:
            for feature in drifted:
                fr = feature_results.get(feature, {})
                recent_alerts.append({
                    "feature": feature,
                    "drift_level": fr.get("drift_level", "MEDIUM"),
                    "message": f"Drift detected for {feature}",
                })

        return {
            "status": "drift_detected" if len(drifted) > 0 else "stable",
            "timestamp": datetime.utcnow().isoformat(),
            "observations": total,
            "drift_detected": len(drifted) > 0,
            "drift_score": round(len(drifted) / len(feature_results), 2),
            "drifted_features": drifted,
            "features": feature_results,
            "feature_results": feature_results,
            "recent_alerts": recent_alerts,
            "baseline_features": sorted(_base.keys()),
        }

    def check_drift(self, reference_data=None, current_data=None, feature_cols=None):
        if reference_data is not None and current_data is not None:
            ref_df = pd.DataFrame(reference_data)
            cur_df = pd.DataFrame(current_data)
            if len(ref_df) < self.min_samples or len(cur_df) < self.min_samples:
                return {
                    "status": "insufficient_data",
                    "drift_detected": False,
                    "drift_score": 0.0,
                    "reason": "insufficient data",
                    "reference_samples": len(ref_df),
                    "current_samples": len(cur_df),
                }
            return run_drift_analysis(ref_df, cur_df, feature_cols=feature_cols)

        return self._baseline_drift_check()


drift_detector = DriftDetector()


def _sanitize(obj):
    """Convert numpy types to native Python for JSON serialization."""
    import numpy as np
    if isinstance(obj, dict):
        return {_sanitize(k): _sanitize(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_sanitize(i) for i in obj]
    if isinstance(obj, (np.bool_,)):
        return bool(obj)
    if isinstance(obj, (np.integer,)):
        return int(obj)
    if isinstance(obj, (np.floating,)):
        return float(obj)
    return obj