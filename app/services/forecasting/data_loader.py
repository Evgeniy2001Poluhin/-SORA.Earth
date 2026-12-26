"""Centralized data loading for forecast training."""

from bisect import bisect_right
from collections import defaultdict
from datetime import timedelta
import logging
import math
import pandas as pd
from sqlalchemy.orm import Session
from typing import Literal

log = logging.getLogger(__name__)

MetricType = Literal["score", "prob", "co2_reduction"]
UPPER_LIMIT = {"score": 100.0, "prob": 1.0, "co2_reduction": float("inf")}


class InvalidSeriesValue(ValueError):
    """The selected public series cannot be interpreted on its declared scale."""


def _legacy_percentage_ids(db, rows):
    """Recognize the paired percentage writes of the pre-ownership evaluate API.

    At f8b000dd8, calculate_esg multiplied by 100. The evaluate handler
    committed that exact result to predictions_log, then to evaluations.
    No FK exists. Require exact inputs and outputs, a versioned evaluate
    log preceding the evaluation by <1 s, and uniqueness in both directions.
    Never infer a unit from the size of the number or the calendar date.
    """
    from app.database import Evaluation, PredictionLog as P
    from app.project_access import shared_data_predicate

    candidates = defaultdict(list)
    for row in rows:
        if (not isinstance(row, Evaluation) or row.success_probability is None
                or row.created_at is None or row.owner_user_id is not None
                or row.saved_at_utc is not None or row.calculation_provenance is not None):
            continue
        key = (row.budget, row.co2_reduction, row.social_impact, row.duration_months,
               row.total_score, row.success_probability)
        if all(v is not None and math.isfinite(v) for v in key):
            candidates[key].append(row)
    if not candidates:
        return set()

    # One projected, public-only query. No project names or private inputs.
    logs = (db.query(P.timestamp, P.model_version, P.budget, P.co2_reduction,
                     P.social_impact, P.duration_months, P.esg_total_score, P.probability)
            .filter(shared_data_predicate(P), P.owner_user_id.is_(None),
                    P.endpoint == "evaluate", P.timestamp.isnot(None))
            .order_by(P.timestamp, P.id))
    by_key = defaultdict(list)
    for timestamp, version, *fields in logs:
        key = tuple(fields)
        if key in candidates:
            by_key[key].append((timestamp, version))

    matched = set()
    for key, events in by_key.items():
        times = [event[0] for event in events]
        used = set()
        for row in candidates[key]:
            start = bisect_right(times, row.created_at - timedelta(seconds=1))
            end = bisect_right(times, row.created_at)
            if start == end:
                continue
            version = events[start][1] or ""
            if (end != start + 1 or start in used
                    or not version.startswith(("seed:", "active:")) or not version.split(":", 1)[1]):
                raise InvalidSeriesValue("prob")
            used.add(start)
            matched.add(row.id)
    # A partial log is unsafe: 0.5 may mean either 50% or half a percent.
    # Retain the fraction contract for a pure public fraction corpus, but
    # never blend it with an incompletely identified percentage cohort.
    if matched and len(matched) != sum(r.success_probability is not None for r in rows):
        raise InvalidSeriesValue("prob")
    return matched


def load_time_series(db: Session, metric: MetricType) -> pd.DataFrame:
    """Load evaluation history as a gap-free daily series.

    The shared forecast uses scores in [0, 100], probability estimates as
    fractions in [0, 1], and nonnegative tonnes/year. Reject a series with
    out-of-scale values before aggregation. Missing (NULL) inputs are omitted.

    Pipeline, in order:

    1. evaluations sharing a date are aggregated into a daily mean;
    2. the series is reindexed onto every calendar day between the first and
       last observation, and interior gaps are filled by linear interpolation;
    3. every row is marked `is_observed`: True where a value was recorded,
       False where step 2 manufactured it.

    No row is produced outside the observed range: there is no backward or
    forward extension, and nothing is emitted before the first or after the last
    observation.

    What the caller has to account for:

    * **`is_observed` says which rows are real.** A row is True when a value was
      recorded for that date and False when the interpolation manufactured it.
      Both carry a `y`; only one is a measurement.
    * **Observed values are returned as measured.** A centred rolling mean used
      to be applied to the whole column, so a value at an observed date was not
      the measurement taken that day. It is now.
    * **`len()` is a calendar span, not a count of observations.** Interpolation
      is what makes it large. A long, sparsely observed range and a short, fully
      observed one return the same number of rows, so the length of this frame
      is not evidence that the data are sufficient for anything. The count is
      `int(df["is_observed"].sum())`; there is deliberately no second field
      holding it, because two records of one fact drift apart.

    Readiness is not decided here. This loader applies no threshold of its own;
    whether a series supports a given model is ensemble policy, in
    `app/services/forecasting/ensemble.py`.

    Args:
        db: SQLAlchemy database session
        metric: Target metric name (score/prob/co2_reduction)

    Returns:
        DataFrame with columns ["ds", "y", "is_observed"] -- one row per calendar
        day from the first to the last observation. Empty (same columns) when
        there are no rows or no values for the metric.
    """
    from app.database import Evaluation
    from app.project_access import shared_data_predicate

    # The shared corpus only, before the daily mean and the interpolation. A
    # saved pilot evaluation is one person's project; in a daily mean it would
    # move the public series, and in the count it would make a series look
    # better supported than the public data are.
    rows = (db.query(Evaluation).filter(shared_data_predicate(Evaluation))
            .order_by(Evaluation.created_at.asc(), Evaluation.id.asc()).all())
    if not rows:
        return pd.DataFrame(columns=["ds", "y", "is_observed"])

    # A bad value can otherwise disappear into a plausible daily mean.
    # Shared forecasts use fractions. Private project percentages are out
    # of scope, and the magnitude of an individual row cannot prove its unit.
    field = {"score": "total_score", "prob": "success_probability",
             "co2_reduction": "co2_reduction"}[metric]
    percentages = _legacy_percentage_ids(db, rows) if metric == "prob" else set()
    recs = []
    for row in rows:
        value = getattr(row, field)
        if value is None:
            continue
        if percentages and row.id in percentages:
            value = value / 100.0
        if not math.isfinite(value) or not 0 <= value <= UPPER_LIMIT[metric]:
            raise InvalidSeriesValue(metric)
        recs.append({"ds": pd.to_datetime(str(row.created_at)[:19]), "y": float(value)})

    # Naming the columns here is what keeps the empty result usable: `recs` is
    # already filtered by `is not None`, so rows-present/all-NULL arrives as an
    # empty list, and a DataFrame built from one has no columns at all. This
    # frame is returned as-is below, so the schema set here is the schema the
    # caller sees.
    df = pd.DataFrame(recs, columns=["ds", "y"]).dropna()
    if df.empty:
        # The same three columns as the populated path. An empty frame with a
        # different shape is the defect this loader already had once: a caller
        # doing df["is_observed"] would get a KeyError on the one input it is
        # most likely to hit, and the docstring would be wrong about the case
        # nobody looks at.
        return df.assign(is_observed=pd.Series(dtype=bool))

    # Aggregate to daily mean
    df = df.set_index("ds").resample("D")["y"].mean().reset_index()

    if not all(math.isfinite(v) for v in df["y"].dropna()):
        raise InvalidSeriesValue(metric)

    # Fill ALL date gaps with interpolation (creates continuous time series)
    date_range = pd.date_range(start=df["ds"].min(), end=df["ds"].max(), freq="D")
    # Taken from the values, not from the index. `resample("D")` above already
    # emits a row for every calendar day, with NaN where nothing was recorded,
    # so by this point "the date is present" is true of every date and says
    # nothing. What still distinguishes them is whether a value survived.
    #
    # Measured while writing this: reading the index instead marked all five
    # rows of a two-observation series as observed -- the exact confusion #132
    # is about, reproduced inside its own fix.
    df = df.set_index("ds")
    observed_dates = set(df.index[df["y"].notna()])
    df = df.reindex(date_range).interpolate(method="linear").reset_index()
    df.columns = ["ds", "y"]
    df["is_observed"] = df["ds"].isin(observed_dates)

    # REMOVED: Synthetic extension with random noise pollutes training
    # Instead: Lower LSTM threshold to work with real interpolated data
    # Original issue: np.random.normal() creates non-deterministic data
    # → Different model every restart, metrics meaningless, forecasts unstable

    # REMOVED: a centred 3-day rolling mean, applied to the whole column.
    #
    # It was described as light smoothing to reduce noise. Measured, it does
    # the opposite of what that implies: on an interpolated stretch the values
    # are already linear and a centred mean is the identity there -- the shift
    # is exactly 0.000000. The only rows it can change are the observed ones.
    # Three consecutive observations 10, 100, 10 came back as 55, 40, 55, so a
    # measured peak of 100 was reported as 40.
    #
    # A step that is the identity everywhere except on measurements, and whose
    # only effect is to alter measurements, cannot be defended as noise
    # reduction. Consumers wanting a smoothed series can smooth one; they
    # cannot recover a measurement this had already overwritten.

    log.info("Time series for %s: %d days spanning %s..%s, %d observed",
             metric, len(df), df["ds"].min().date(), df["ds"].max().date(),
             int(df["is_observed"].sum()))
    return df
