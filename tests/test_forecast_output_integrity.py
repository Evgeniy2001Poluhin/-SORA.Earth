"""API boundary checks for untrusted forecaster output (no model fits)."""

import asyncio

import pandas as pd
import pytest

from app.api import forecast as forecast_api
from app.services.forecasting.base import ForecastResult


def _series():
    return pd.DataFrame({
        "ds": pd.date_range("2026-01-01", periods=4, freq="D"),
        "y": [40.0, 42.0, 44.0, 46.0],
        "is_observed": [True, False, True, True],
    })


def _result(*, dates=None, yhat=None, lower=None, upper=None, confidence="high"):
    return ForecastResult(
        dates=dates or ["2026-01-05", "2026-01-06"],
        yhat=yhat or [55.0, 56.0],
        yhat_lower=lower or [50.0, 51.0],
        yhat_upper=upper or [60.0, 61.0],
        model_name="Ensemble",
        model_version="test",
        confidence=confidence,
        metadata={"interval_level": 0.9},
    )


def _run(monkeypatch, result, *, horizon=2):
    saved = []
    monkeypatch.setattr(forecast_api.np, "polyfit", lambda *args: [2.0, 40.0])
    monkeypatch.setattr(forecast_api, "_query_time_series", lambda *_: _series())
    monkeypatch.setattr(forecast_api, "_fit_and_predict", result if callable(result) else lambda *args: result)
    monkeypatch.setattr(
        forecast_api, "_store_forecast_history",
        lambda **kwargs: saved.append(kwargs),
    )
    response = asyncio.run(forecast_api.forecast(
        horizon=horizon, metric="score", model="ensemble", country=None, db=object()
    ))
    return response, saved


@pytest.mark.parametrize("bad", [
    _result(yhat=[float("nan"), 56.0]),
    _result(upper=[float("inf"), 61.0]),
    _result(lower=[65.0, 50.0]),
    _result(yhat=[True, 56.0]),
    _result(yhat=[55.0]),  # inconsistent horizon lengths
    _result(dates=["2026-01-05", "2026-01-07"]),  # skipped forecast day
    _result(dates=["2026-01-04", "2026-01-05"]),  # overlaps observed history
])
def test_invalid_model_output_is_not_returned_or_persisted(monkeypatch, bad):
    response, saved = _run(monkeypatch, bad)

    assert response.model == "LinearTrend"
    assert len(response.forecast) == 2
    assert saved == []


def test_clipped_forecast_persists_response_confidence(monkeypatch):
    response, saved = _run(monkeypatch, _result(
        yhat=[120.0, 121.0], lower=[110.0, 111.0], upper=[130.0, 131.0],
        confidence="high",
    ))

    assert [point.yhat for point in response.forecast] == [100.0, 100.0]
    assert response.confidence == "low"
    assert len(saved) == 1
    assert saved[0]["forecast"] == response.forecast
    assert saved[0]["confidence"] == response.confidence


def test_valid_output_keeps_dates_and_interval(monkeypatch):
    response, saved = _run(monkeypatch, _result(confidence="medium"))

    assert [p.is_observed for p in response.history] == [True, False, True, True]
    assert [point.ds for point in response.forecast] == ["2026-01-05", "2026-01-06"]
    assert [(p.yhat_lower, p.yhat, p.yhat_upper) for p in response.forecast] == [
        (50.0, 55.0, 60.0), (51.0, 56.0, 61.0),
    ]
    assert len(saved) == 1
    assert saved[0]["forecast"] == response.forecast
    assert saved[0]["confidence"] == response.confidence == "medium"


@pytest.mark.parametrize(("metric", "expected"), [
    ("co2_reduction", [48.0, 50.0]),
    ("prob", [1.0, 1.0]),
    ("score", [48.0, 50.0]),
])
def test_linear_units(monkeypatch, metric, expected):
    # Known coefficients, no training or real data.
    monkeypatch.setattr(forecast_api.np, "polyfit", lambda *args: [2.0, 40.0])
    result = forecast_api._linear_forecast(_series(), 2, metric, [])
    assert [point.yhat for point in result.forecast] == expected
    assert [point.yhat_upper for point in result.forecast] == expected
    assert [point.yhat_lower for point in result.forecast] == expected


@pytest.mark.parametrize("change", ["earlier", "observed", "dates", "country", "global"])
def test_forecast_cache_requires_the_same_series_and_country(monkeypatch, change):
    """No training. A stand-in reports the series for which it was built."""
    from app.services.forecasting.cache import ForecastModelCache

    cache = ForecastModelCache()
    monkeypatch.setattr(forecast_api, "forecast_cache", cache)
    calls = []

    class Stub:
        def fit(self, df, target_col, country):
            self.identity = (df.ds.iloc[0], float(df.y.iloc[0]), country)
            calls.append(self.identity)

        def predict(self, horizon):
            return self.identity, horizon

    monkeypatch.setattr(forecast_api.ModelRegistry, "get", lambda *args: Stub())
    df = pd.DataFrame({
        "ds": pd.date_range("2026-02-01", periods=12),
        "y": [45.0] * 12,
        "is_observed": [True] * 12,
    })
    country = "DE"
    run = forecast_api._fit_and_predict
    first, _ = run("prophet", "score", df, 14, country)
    assert run("prophet", "score", df.copy(), 30, country) == (first, 30)
    assert len(calls) == 1
    other = df.copy()
    if change == "earlier":
        other.loc[0, "y"] = 48.0
    elif change == "observed":
        other.loc[0, "is_observed"] = False
    elif change == "dates":
        other["ds"] += pd.Timedelta(days=1)
    else:
        country = "FR" if change == "country" else None
    assert run("prophet", "score", other, 14, country)[0] != first
    assert len(calls) == 2
    assert run("prophet", "score", df, 7, "DE") == (first, 7)
    assert len(calls) == 2
    assert cache.invalidate("prophet") == 2
    assert cache.size == 0


@pytest.mark.parametrize("shifted", [True, False])
def test_ensemble_fallback_records_only_the_model_that_supplied_the_result(monkeypatch, shifted):
    from unittest.mock import Mock
    from app.services.forecasting.ensemble import EnsembleForecaster

    # LSTM returns the correct dates first. The API cannot detect a shifted
    # second contribution once the ensemble discards the latter's dates.
    prophet = _result(dates=["2026-01-06", "2026-01-07"] if shifted else None)
    prophet.model_name = "Prophet"
    standalone = _result()
    standalone.model_name = "Prophet"
    lstm = _result(yhat=[51.0, 52.0])
    lstm.model_name = "LSTM"
    ensemble = EnsembleForecaster()
    for component, result in [(ensemble.prophet, prophet), (ensemble.lstm, lstm), (ensemble.linear, None)]:
        monkeypatch.setattr(component, "fit", Mock())
        monkeypatch.setattr(component, "predict", Mock(return_value=result))
    # Exercise the real forecast origin and routing without training.
    dates = pd.date_range(end="2026-01-04", periods=35)
    ensemble.fit(pd.DataFrame({"ds": dates, "y": [45.0] * len(dates)}), "y")

    def run(model, metric, frame, horizon, country):
        return ensemble.predict(horizon) if model == "ensemble" else standalone

    response, saved = _run(monkeypatch, run)
    assert response.model == ("Prophet" if shifted else "Ensemble")
    assert [row["model"] for row in saved] == [response.model]
    assert response.forecast[0].yhat == pytest.approx(55.0 if shifted else 54.2)


def _sparse_series(count):
    return pd.DataFrame({
        "ds": pd.date_range("2026-03-01", periods=35),
        "y": [float(x) for x in range(35)],
        "is_observed": [True] * (count - 1) + [False] * (35 - count) + [True],
    })


@pytest.mark.parametrize("model", ["linear", "ensemble", "prophet", "lstm"])
def test_two_observations_cannot_support_a_projection_over_a_long_span(monkeypatch, model):
    from unittest.mock import Mock

    call = Mock(side_effect=RuntimeError("should not fit"))
    monkeypatch.setattr(forecast_api, "_query_time_series", lambda *_: _sparse_series(2))
    monkeypatch.setattr(forecast_api, "_fit_and_predict", call)
    monkeypatch.setattr(forecast_api.np, "polyfit", Mock(return_value=[1.0, 0.0]))
    result = asyncio.run(forecast_api.forecast(
        horizon=2, metric="score", model=model, country=None, db=object()
    ))
    assert len(result.history) == 35 and sum(p.is_observed for p in result.history) == 2
    assert result.forecast == [] and result.confidence is None
    call.assert_not_called()
    forecast_api.np.polyfit.assert_not_called()


@pytest.mark.parametrize("count,expected", [(32, "Prophet"), (33, "LSTM")])
def test_direct_lstm_requires_real_observations_and_has_no_provenance_feature(monkeypatch, count, expected):
    from app.services.forecasting.cache import ForecastModelCache

    frame = _sparse_series(count)
    fitted, saved = [], []

    class Stub:
        def __init__(self, name):
            self.name = name

        def fit(self, df, target_col, country):
            fitted.append((self.name, df.copy()))

        def predict(self, horizon):
            result = _result(dates=["2026-04-05", "2026-04-06"])
            result.model_name = self.name
            return result

    monkeypatch.setattr(forecast_api, "forecast_cache", ForecastModelCache())
    monkeypatch.setattr(forecast_api.ModelRegistry, "get", lambda m: Stub({"prophet": "Prophet", "lstm": "LSTM"}[m]))
    monkeypatch.setattr(forecast_api, "_query_time_series", lambda *_: frame)
    monkeypatch.setattr(forecast_api, "_store_forecast_history", lambda **kw: saved.append(kw))
    for _ in range(2):
        result = asyncio.run(forecast_api.forecast(
            horizon=2, metric="score", model="lstm", country=None, db=object()
        ))
        assert result.model == expected and len(result.history) == 35
        assert result.metadata.get("lstm_min_observations") == (33 if count < 33 else None)
        assert saved[-1]["metadata"] == result.metadata
    assert [row["model"] for row in saved] == [expected] * 2
    assert [name for name, _ in fitted] == [expected]
    expected_frame = frame if count == 33 else frame.loc[frame.is_observed]
    pd.testing.assert_frame_equal(fitted[0][1], expected_frame[["ds", "y"]])


def test_linear_uses_measured_values_and_preserves_elapsed_calendar_time(monkeypatch):
    from unittest.mock import Mock

    fit = Mock(return_value=[1.0, 0.0])
    monkeypatch.setattr(forecast_api.np, "polyfit", fit)
    result = forecast_api._linear_forecast(_sparse_series(3), 2, "score", [])
    x, y, degree = fit.call_args.args
    assert list(x) == list(y) == [0, 1, 34]
    assert degree == 1
    assert [p.ds for p in result.forecast] == ["2026-04-05", "2026-04-06"]
    assert [p.yhat for p in result.forecast] == [35.0, 36.0]


def _source_rows(metric, values):
    from types import SimpleNamespace
    from unittest.mock import MagicMock

    fields = {"score": "total_score", "prob": "success_probability", "co2_reduction": "co2_reduction"}
    rows = [SimpleNamespace(created_at="2026-03-01 10:00:00", **{fields[metric]: value})
            for value in values]
    db = MagicMock()
    db.query.return_value.filter.return_value.order_by.return_value.all.return_value = rows
    return db


@pytest.mark.parametrize(("metric", "values"), [
    ("prob", [1.4, 0.1]),  # Looks like a perfectly plausible 75% after aggregation.
    ("prob", [0.6, 74]),
    ("prob", [0.6, float("nan")]),
    ("score", [110, 30]),
    ("co2_reduction", [-5, 25]),
    ("co2_reduction", [float("inf")]),
])
def test_bad_public_input_cannot_hide_in_a_daily_mean(metric, values):
    from fastapi import HTTPException

    with pytest.raises(HTTPException) as exc:
        asyncio.run(forecast_api.forecast(
            horizon=1, metric=metric, model="linear", country=None, db=_source_rows(metric, values),
        ))
    assert exc.value.status_code == 503
    assert exc.value.detail["reason_code"] == "invalid_forecast_scale"


@pytest.mark.parametrize(("metric", "values", "mean"), [
    ("prob", [None, 0, 0.6, 0.8, 1], 0.6),
    ("score", [None, 0, 100], 50),
    ("co2_reduction", [None, 12, 24], 18),
])
def test_valid_shared_values_keep_their_own_units(metric, values, mean):
    response = asyncio.run(forecast_api.forecast(
        horizon=1, metric=metric, model="linear", country=None, db=_source_rows(metric, values),
    ))
    assert [(p.y, p.is_observed) for p in response.history] == [(mean, True)]
    assert not response.forecast
