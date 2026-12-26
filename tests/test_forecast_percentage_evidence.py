"""Public forecast reads percent only from uniquely paired legacy evaluate writes."""

from datetime import datetime, timedelta
from uuid import uuid4

import pytest
import sqlalchemy as sa
from sqlalchemy.orm import Session

from app.database import Evaluation, PredictionLog
from app.services.forecasting.data_loader import InvalidSeriesValue, load_time_series

DAY = datetime(2026, 3, 5, 12)
INPUTS = dict(budget=100, co2_reduction=10, social_impact=6, duration_months=12)


@pytest.fixture()
def db():
    engine = sa.create_engine("sqlite://")
    Evaluation.__table__.create(engine)
    PredictionLog.__table__.create(engine)
    with Session(engine) as session:
        yield session
    engine.dispose()


def pair(db, value=78, when=DAY):
    ev = Evaluation(**INPUTS, data_scope="public", total_score=61,
                    success_probability=value, created_at=when)
    log = PredictionLog(**INPUTS, data_scope="public", esg_total_score=61,
                        probability=value, endpoint="evaluate", model_version="seed:1",
                        timestamp=when - timedelta(milliseconds=2))
    db.add_all([ev, log])
    return ev, log


def test_percentages_before_averaging_even_below_one_preserve_gaps(db):
    e, _ = pair(db, 0.5)
    pair(db, 50)
    pair(db, 100, DAY + timedelta(days=3))
    db.commit()

    frame = load_time_series(db, "prob")
    assert list(frame.is_observed) == [True, False, False, True]
    assert frame.y.iloc[0] == pytest.approx((0.005 + 0.5) / 2)
    assert frame.y.iloc[-1] == 1
    assert e.success_probability == 0.5
    assert not db.dirty
    assert load_time_series(db, "score").y.tolist() == [61] * 4


def test_partial_legacy_log_cannot_turn_half_a_percent_into_fifty_percent(db):
    pair(db, 50)
    _, missing = pair(db, 0.5, DAY + timedelta(days=1))
    db.expunge(missing)
    db.commit()
    with pytest.raises(InvalidSeriesValue):
        load_time_series(db, "prob")


@pytest.mark.parametrize("change", [
    {"model_version": "unknown"}, {"endpoint": "predict"}, {"probability": 77},
    {"budget": 999}, {"duration_months": 2}, {"social_impact": 7},
    {"co2_reduction": 2}, {"esg_total_score": 62}, {"timestamp": DAY - timedelta(seconds=1)},
    {"timestamp": DAY + timedelta(microseconds=1)},
    {"data_scope": "pilot", "owner_user_id": uuid4()},
])
def test_unmatched_log_cannot_authorize_conversion(db, change):
    _, log = pair(db)
    for field, value in change.items():
        setattr(log, field, value)
    db.commit()
    with pytest.raises(InvalidSeriesValue):
        load_time_series(db, "prob")


@pytest.mark.parametrize("reason", ["duplicate_write", "duplicate_log", "provenance", "too_high", "negative"])
def test_ambiguous_pairs_and_invalid_sources_still_fail(db, reason):
    e, log = pair(db)
    if reason.startswith("duplicate"):
        other, event = pair(db)
        db.expunge(other if reason == "duplicate_log" else event)
    elif reason == "provenance":
        e.calculation_provenance = {"version": 1}
    else:
        e.success_probability = log.probability = 101 if reason == "too_high" else -1
    db.commit()
    with pytest.raises(InvalidSeriesValue):
        load_time_series(db, "prob")
