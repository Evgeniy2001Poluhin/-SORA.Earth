from typing import Optional


def new_run_id() -> str:
    """The identity of one physical retrain (#199 phase 2A).

    Minted by whoever starts the run, and passed down. A caller that already
    holds one must hand it over rather than mint a second, or the cycle splits
    into two runs again -- which is the state this replaces.
    """
    import uuid
    return str(uuid.uuid4())


def _start_retrain_log(trigger_source: str = "manual", job_name: str = "model_retrain",
                       run_id: Optional[str] = None):
    """Open a journal row, returning its id.

    `run_id` is the identity of the physical retrain (#199 phase 2A). A caller
    that will write a second row for the same run mints one with `new_run_id()`
    and passes it to both. Omitting it gives this row a run of its own, which is
    the old behaviour and is right for a caller that writes only one row.

    The return stays the row id alone: nine existing call sites and tests treat
    it as a scalar, and widening the contract to make forgetting visible is not
    worth breaking them.
    """
    from app.database import SessionLocal, RetrainLog
    from datetime import datetime
    run_id = run_id or new_run_id()
    db = SessionLocal()
    try:
        row = RetrainLog(
            started_at=datetime.utcnow(),
            status="running",
            trigger_source=trigger_source,
            job_name=job_name,
            message="Retraining started",
            run_id=run_id,
        )
        db.add(row)
        db.commit()
        db.refresh(row)
        return row.id
    finally:
        db.close()


def _finish_retrain_log(
    log_id: int,
    status: Optional[str] = None,
    message: Optional[str] = None,
    model_version: Optional[str] = None,
    data_version: Optional[str] = None,
    metrics: Optional[dict] = None,
    error_message: Optional[str] = None,
    training_status: Optional[str] = None,
    registry_status: Optional[str] = None,
    promotion_status: Optional[str] = None,
    failure_reason: Optional[str] = None,
):
    """Close a journal row, writing both the split stages and the old `status`.

    Dual-write (#199 phase 2B). A caller that has been moved passes the stage it
    knows about and `status` is derived by `project_status` -- the single
    definition -- so the twelve readers still filtering on `status` cannot drift
    from the new fields. A caller that has not been moved keeps passing `status`
    and its stage columns stay NULL, exactly as rows written before the columns
    existed do.

    `status` therefore became optional, but it is not defaulted: passing neither
    it nor any stage would write a row claiming to be finished while saying
    nothing about what happened, so that combination raises.
    """
    from app.database import SessionLocal, RetrainLog, project_status
    from datetime import datetime
    import json
    db = SessionLocal()
    try:
        row = db.query(RetrainLog).filter(RetrainLog.id == log_id).first()
        if not row:
            return
        finished_at = datetime.utcnow()
        row.finished_at = finished_at
        row.duration_sec = (finished_at - row.started_at).total_seconds() if row.started_at else None
        stages = (training_status, registry_status, promotion_status)
        if status is None:
            if not any(stages):
                raise ValueError(
                    f"retrain_log {log_id}: finishing a run requires either a status "
                    "or at least one stage outcome"
                )
            status = project_status(training_status, registry_status, promotion_status)

        row.status = status
        row.training_status = training_status
        row.registry_status = registry_status
        row.promotion_status = promotion_status
        row.failure_reason = failure_reason
        row.message = message
        row.model_version = model_version
        row.data_version = data_version
        row.metrics_json = json.dumps(metrics, ensure_ascii=False) if metrics else None

        # The same values, in columns. Written from the dict rather than parsed
        # back out of the string, so the two cannot disagree about one run.
        #
        # The blob stays: it carries whatever a run reports that has no column
        # yet, and it is what makes the migration reversible without a second
        # backfill.
        #
        # `test_samples` matters as much as the score. Comparing two AUCs
        # without it is comparing two numbers -- the promotion gate does that
        # today, and 0.81 against 0.80 on a small test set is noise it cannot
        # see. A confidence bound is the next change and it needs this column
        # to exist first.
        if metrics:
            def _num(key, cast):
                value = metrics.get(key)
                try:
                    return cast(value) if value is not None else None
                except (TypeError, ValueError):
                    return None

            row.roc_auc = _num("roc_auc", float)
            row.accuracy = _num("accuracy", float)
            row.f1_score = _num("f1_score", float)
            row.test_samples = _num("test_samples", int)
            row.train_samples = _num("train_samples", int)

        row.error_message = error_message
        db.commit()
    finally:
        db.close()

import json
import os
import logging
import time
from datetime import datetime

from apscheduler.schedulers.background import BackgroundScheduler
from apscheduler.triggers.cron import CronTrigger
from apscheduler.triggers.interval import IntervalTrigger

logger = logging.getLogger(__name__)


def backend_base_url() -> str:
    """Where the backend answers on the internal network.

    The service has different names in the two compose files -- `app` in
    docker-compose.yml, `backend` in docker-compose.prod.yml -- so any
    hardcoded host is wrong in one of them. It was hardcoded to `app` on
    2026-07-17, and refresh_forecast_metrics has raised on every run in
    production since, twice a minute (#91). nginx was moved back to `backend`
    in the same commit; the scheduler was not.

    The default is production's name, because that is the environment where
    being wrong is expensive and unobserved. Both compose files set the
    variable explicitly so neither relies on this.

    Read at call time rather than at import so a test can set it without
    reloading the module.
    """
    return os.getenv("SORA_BACKEND_URL", "http://backend:8000").rstrip("/")

# From app.prom_metrics, where these actually live, and without a try/except.
#
# This read `from app.main import ...` for six counters that are not defined
# there. The ImportError was caught and all six were set to None, so every
# scheduler metric -- retrains, refreshes, drift, promotions, rejections -- was
# silently not recorded. The cost was still paid: the exception is raised after
# app.main has finished importing torch, SHAP and transformers.
#
# Three of the names also differ. The `_total` suffix belongs to the Prometheus
# metric name, not to the Python variable, so the aliases below are explicit
# rather than assumed:
#
#     sora_drift_detected   -> Counter("sora_drift_detected_total")
#     sora_model_promoted   -> Counter("sora_model_promoted_total")
#     sora_model_rejected   -> Counter("sora_model_rejected_total")
#
# No except: a missing counter is a fault to see, not one to swallow. That is
# what hid this for as long as it lasted.
from app.prom_metrics import (
    sora_retrain_total,
    sora_external_refresh_total,
    sora_full_pipeline_total,
    sora_drift_detected as sora_drift_detected_total,
    sora_model_promoted as sora_model_promoted_total,
    sora_model_rejected as sora_model_rejected_total,
    sora_observation_coverage_gap_days,
    sora_observation_coverage_days_examined,
    sora_observation_coverage_points_examined,
    sora_observation_coverage_last_success_timestamp_seconds,
    sora_drift_check_status,
    sora_drift_check_last_run,
    DRIFT_CHECK_STATUSES,
)

# The promotion decision, shared with the other caller that promotes. Imported at
# module level rather than inside the job: it pulls in no client and touches no
# socket, so there is nothing to defer.



def should_run_scheduler() -> bool:
    import os
    return os.getenv("RUN_SCHEDULER", "false").lower() == "true"

scheduler = BackgroundScheduler(timezone="UTC")

# Jobs that run once at startup, in addition to their schedule (#154).
#
# **Recreating the scheduler container runs every job named here**, so an
# ordinary deployment -- and a rollback, which also recreates containers --
# writes to the database and calls external APIs.
#
# Not an APScheduler default. Measured: `IntervalTrigger(hours=24)` returns a
# first fire time a full interval away, so an interval job left alone does
# nothing at startup. These are forced with `modify_job(next_run_time=now)`.
#
# All five were kept, and the four that arrived without a reason now have one
# (#156, decided 2026-09-19). Until then only one did: a6d5ede added the first
# two under the message "scheduler: run interval ingesters/refresh immediately
# on startup" with an empty body, and #11 added two more without saying why.
# Being in the tuple was not the same as having been chosen, so each entry below
# says what its startup run buys and what it costs. The decision was to supply
# the missing four rather than drop them: each closes a gap that would otherwise
# start at a deployment rather than at a schedule, and none of the four costs
# more than a no-op upsert or a single bounded API pass.
#
#   auto_run_ingesters
#     writes rosstat + sber rows.
#     why at startup: decided in #156. The trigger is IntervalTrigger(hours=24),
#     so without the startup run the first snapshot pass after a release is up
#     to a day away and the freshness of rosstat/sber data depends on when the
#     last deployment happened rather than on the schedule. The cost of closing
#     that gap is measured at zero rows (see repeat, below).
#     repeat: safe, measured on production -- an unchanged snapshot yields the
#     same revision, so the upsert reports inserted=0 and a zero row delta
#     (#121, acceptance round 2).
#
#   auto_refresh_external_data
#     one World Bank API pass, plus one data_refresh_log row per run.
#     why at startup: decided in #156. The trigger is IntervalTrigger(hours=6),
#     so a release would otherwise run for up to six hours on whatever World
#     Bank values the previous process last wrote. The behaviour was already
#     designed around: app/external_data.py gates the full history pass behind
#     SORA_HISTORY_REFRESH *because* this job runs at startup, so that "the
#     first mass ingestion" is not a side effect of a deployment -- which bounds
#     the startup cost to one ordinary pass.
#     repeat: the log row is appended by design; the heavy history pass is off
#     by default. Quota impact per deploy is one pass, not one per country.
#
#   refresh_forecast_metrics
#     reads, and sets Prometheus gauges.
#     why at startup: decided in #156, and kept for the opposite reason to the
#     others. Its trigger is IntervalTrigger(seconds=30), so the gap it closes
#     is half a minute and is not worth much on its own -- but it is the only
#     member of this tuple that neither writes to the database nor calls an
#     external API, so the objection that each entry costs something per release
#     does not apply to it at all. Keeping it is free; removing it would buy
#     nothing.
#     NB: this job does *not* close the window where the forecast gauges have no
#     series after a deployment. That window is up to six hours long and belongs
#     to auto_pretrain_forecast (IntervalTrigger(hours=6)), which is deliberately
#     not in this tuple -- see the monitoring section of CLAUDE.md and #284.
#     repeat: safe -- gauges are set, never incremented.
#
#   auto_openmeteo_ingestion
#     one Open-Meteo fetch, writes `observed` rows.
#     why at startup: decided in #156, and it is the reason already written for
#     its air-quality twin below. The two are the same job shape against the same
#     source on the same IntervalTrigger(hours=1); without the startup run the
#     first weather rows arrive an hour after a deployment, and a restart made
#     specifically to check whether the source works shows nothing for an hour.
#     Only half of that pair was ever written down (#82); this is the other half,
#     not a new argument.
#     repeat: measured 2026-09-19, and it does NOT upsert. This line used to
#     read "derived, not measured" and say that a second run inside the same
#     hour upserts, on the theory that a row's identity is
#     `{region}_{metric}_{event_time}` and Open-Meteo timestamps an hour to a
#     fixed instant. The ingester reads the API's `current` block, whose `time`
#     advances at 15-minute resolution, so a run 15 minutes after another
#     carries a different event_time and INSERTS. On production 3620 point-hours
#     hold more than one row (3620 rows beyond one per hour). The cost of a
#     startup run is therefore ~210 real rows (21 points x 10 indicators), not
#     zero -- they are genuine readings of current conditions rather than
#     duplicates of one instant, which is why this stays a bounded cost and not
#     a correctness problem.
#
#   auto_openmeteo_air_quality_ingestion
#     one Open-Meteo fetch, writes `observed` rows.
#     why at startup: STATED (#82) -- without it the first air-quality rows
#     arrive an hour after a deployment, and a restart made specifically to
#     check whether the source works shows nothing for an hour.
#     repeat: same as above -- it inserts rather than upserts, ~126 rows per
#     startup run (21 points x 6 indicators).
#
# auto_openaq_ingestion is deliberately absent: the job is not registered unless
# SORA_OPENAQ_ENABLED is set, and an immediate run of a job that does not exist
# is not an error worth logging.
#
# #156 is closed: all five stay, and the four reasons above were supplied by the
# decision rather than found by more archaeology -- the commits genuinely do not
# say why. What was decided is the operational intent, not the history: a gap in
# ingestion or in external data should start at a schedule, never at a release,
# and none of the five costs more than a no-op upsert or one bounded API pass.
#
# That reasoning is what a sixth entry has to meet. "It was already in the tuple"
# is still not a reason, and neither is "the other five are there".
#
# tests/test_startup_jobs_contract.py pins the membership. Adding a sixth entry
# has to be a decision rather than something that happens while editing nearby.
RUN_IMMEDIATELY_ON_STARTUP = (
    "auto_run_ingesters",
    "auto_refresh_external_data",
    "refresh_forecast_metrics",
    "auto_openmeteo_ingestion",
    "auto_openmeteo_air_quality_ingestion",
)


def retrain_models(trigger_source: str = "manual"):
    """Auto-retrain all ML models, invalidate cache, and persist retrain log to DB."""
    from app.locks import RedisLock

    log_id = _start_retrain_log(trigger_source=trigger_source, job_name="model_retrain")
    lock = RedisLock(key="sora:lock:model_retrain", timeout=600)

    if not lock.acquire():
        logger.warning("Retrain skipped: another retrain is already running")
        _finish_retrain_log(
            log_id=log_id,
            status="skipped",
            message="Retrain skipped: lock already held",
            metrics={"status": "skipped", "reason": "lock_held"},
        )
        return {"status": "skipped", "reason": "lock_held"}

    started_at = datetime.utcnow()
    start_time = time.time()
    logger.info("=== AUTO-RETRAIN started at %s ===", started_at.isoformat())

    status = {
        "started_at": started_at.isoformat(),
        "status": "running",
        "retrain_id": log_id,
    }

    try:
        from app.services.retraining import _do_retrain

        result = _do_retrain(min_samples=50, trigger_source=trigger_source)
        metrics = result.get("metrics", {}) if isinstance(result, dict) else {}
        status["metrics"] = metrics
        status["status"] = "success"

        _finish_retrain_log(
            log_id=log_id,
            status="success",
            message="Retraining completed successfully",
            metrics=metrics,
        )
        logger.info("Retrain completed: %s", metrics)
        if sora_retrain_total: sora_retrain_total.labels(status="success").inc()

    except ImportError:
        status["status"] = "skipped"
        status["reason"] = "training module not found"

        _finish_retrain_log(
            log_id=log_id,
            status="skipped",
            message="training module not found",
            metrics={"status": "skipped", "reason": "training_module_not_found"},
        )
        logger.warning("Retrain skipped: training module not available")

    except Exception as e:
        status["status"] = "error"
        status["error"] = str(e)

        _finish_retrain_log(
            log_id=log_id,
            status="failed",
            message="Retraining failed",
            error_message=str(e),
        )
        logger.exception("Retrain failed: %s", e)

    try:
        # Only the prediction cache. This used to delete every `sora:*` key,
        # which includes the lock this very function holds and the locks of
        # every other running job -- so a retrain released concurrent closed
        # loops and ingests. invalidate_prediction_cache stays inside
        # `sora:cache:*`.
        from app.redis_cache import invalidate_prediction_cache
        cache_cleared = invalidate_prediction_cache()
        status["cache_cleared"] = cache_cleared
        logger.info("Prediction cache invalidated: %d keys", cache_cleared)
    except Exception as e:
        status["cache_cleared"] = 0
        logger.warning("Cache invalidation failed: %s", e)

    duration = round(time.time() - start_time, 2)
    finished_at = datetime.utcnow()
    status["duration_sec"] = duration
    status["finished_at"] = finished_at.isoformat()

    try:
        _finish_retrain_log(
            log_id=log_id,
            status="success" if status["status"] == "success" else ("skipped" if status["status"] == "skipped" else "failed"),
            message="Retraining completed successfully" if status["status"] == "success" else status.get("reason", "Retraining failed"),
            metrics=status.get("metrics"),
            error_message=status.get("error"),
        )
    except Exception:
        pass
    finally:
        lock.release()

    return status

#: What `app/external_data.py:refresh_live_data` already records as the source
#: of this refresh. Taken from there rather than invented, so the label means
#: the same thing as the `data_refresh_log` row beside it.
EXTERNAL_REFRESH_SOURCE = "world_bank_oecd"


def scheduled_refresh_external_data():
    """Refresh external ESG data under a distributed lock.

    **This function writes no row.** `refresh_live_data` opens one before it
    starts, with `started_at`, `source`, the trigger it was given and the
    status it measured, and closes it in its own `finally` whether the run
    succeeds, degrades or raises. There is nothing left for a wrapper to
    record.

    It used to add a second one anyway, and that row was invented rather than
    merely redundant. It read `status`, `countries_fetched`, `total_countries`
    and `message` out of the returned dictionary, which carried none of those
    keys -- so every scheduled refresh appended a row saying `success`, 0 of 0
    countries, no `started_at`, no `source`, and `trigger_source` left to the
    column default of `manual`. On production that was 33 fabricated rows
    beside 33 real ones: the counters in `/admin/diagnostics` doubled, every
    automatic run was filed as manual, and a `degraded` refresh left one
    honest row and one claiming success (#289).
    """
    from app.locks import RedisLock

    lock = RedisLock(key="sora:lock:external_refresh", timeout=300)
    if not lock.acquire():
        logger.warning("External refresh skipped: another refresh is already running")
        # Counted, not passed over: a refresh that keeps being skipped looks
        # exactly like one that keeps succeeding if only successes are counted.
        sora_external_refresh_total.labels(
            source=EXTERNAL_REFRESH_SOURCE, outcome="skipped").inc()
        return {"status": "skipped", "reason": "lock_held"}

    try:
        from app.external_data import refresh_live_data
        result = refresh_live_data(trigger_source="auto_scheduler") or {}

        # Subscripted, not `.get(..., "success")`. The default was what made
        # the old row unfalsifiable: a missing key answered "success" instead
        # of raising, and nothing distinguished a healthy run from a contract
        # that had quietly changed underneath.
        status = result["status"]

        logger.info(
            "External data refresh completed: %s",
            {
                "status": status,
                "countries_fetched": result.get("countries_fetched"),
                "total_countries": result.get("total_countries"),
            },
        )
        # The outcome the run recorded for itself, not "it did not raise":
        # `refresh_live_data` reports its own partial and error states, and
        # collapsing those into success is how a broken source reads as healthy.
        # `degraded` counts as failed here rather than gaining a label value of
        # its own, so the series Grafana already queries keeps its shape.
        sora_external_refresh_total.labels(
            source=EXTERNAL_REFRESH_SOURCE,
            outcome="success" if status == "success" else "failed",
        ).inc()
        return result

    except Exception as e:
        logger.exception("External data refresh failed: %s", e)
        sora_external_refresh_total.labels(
            source=EXTERNAL_REFRESH_SOURCE, outcome="failed").inc()
        return {"status": "error", "message": str(e)}

    finally:
        lock.release()

def get_retrain_log(limit: int = 20):
    from app.database import SessionLocal, RetrainLog
    import json

    db = SessionLocal()
    try:
        rows = (
            db.query(RetrainLog)
            .order_by(RetrainLog.started_at.desc())
            .limit(limit)
            .all()
        )

        result = []
        for r in rows:
            try:
                metrics = json.loads(r.metrics_json) if r.metrics_json else None
            except Exception:
                metrics = r.metrics_json

            result.append({
                "id": r.id,
                "started_at": r.started_at.isoformat() if r.started_at else None,
                "finished_at": r.finished_at.isoformat() if r.finished_at else None,
                "duration_sec": r.duration_sec,
                "status": r.status,
                "trigger_source": r.trigger_source,
                "job_name": r.job_name,
                "model_version": r.model_version,
                "data_version": r.data_version,
                "message": r.message,
                "error_message": r.error_message,
                "metrics": metrics,
            })
        return result
    finally:
        db.close()


def _physical_runs_or_none():
    """How many retrains this database records, or None if it cannot be read.

    The Redis branch decorates the scheduler container's payload with this
    figure; the fallback branches returned a literal `0` and a row count
    respectively. Only Redis is unavailable in those branches -- the database
    is the same one the other branch queries -- so `0` told an operator the
    closed loop had never run, and the row count told them it had run twice as
    often as it had (#199 point 10: the loop writes two rows per cycle).

    None rather than 0 when the count itself fails: a number nobody could read
    is not zero.
    """
    try:
        from app.database import SessionLocal, count_physical_runs
        db = SessionLocal()
        try:
            return count_physical_runs(db)
        finally:
            db.close()
    except Exception:
        logger.warning("scheduler status: the run count could not be read", exc_info=True)
        return None


def get_scheduler_status():
    """
    Fetch scheduler status from Redis (published by scheduler container).
    Falls back to local scheduler if Redis unavailable or scheduler container not running.
    """
    import json
    from datetime import datetime

    # Try to get status from Redis first (scheduler container publishes it)
    try:
        from app.redis_cache import redis_client, REDIS_AVAILABLE

        if REDIS_AVAILABLE:
            logger.info("Redis available, trying to get scheduler status...")
            status_json = redis_client.get("sora:scheduler:status")
            logger.info("Redis status_json type: %s, value: %s", type(status_json), str(status_json)[:100] if status_json else None)
            if status_json:
                status = json.loads(status_json)

                # Retrains, not the rows they wrote (#199 contract point 10).
                # This loop writes two rows per cycle itself -- the training and
                # the decision -- so a row count here reported its own work at
                # double. A count that cannot be read is None, not 0.
                status["retrain_history_count"] = _physical_runs_or_none()

                status["source"] = "scheduler_container"
                return status
    except Exception as e:
        logger.warning("Failed to fetch scheduler status from Redis: %s", e)

    # Fallback: check local scheduler (will be empty in app container)
    jobs = []
    for job in scheduler.get_jobs():
        jobs.append({
            "id": job.id,
            "name": job.name,
            "trigger": str(job.trigger),
            "next_run": str(job.next_run_time) if job.next_run_time else None,
        })

    if not jobs and not scheduler.running:
        # Local scheduler is empty and not running
        # No `enabled`. This branch has just failed to reach the scheduler
        # container, and the field described that container. It read
        # SORA_SCHEDULER, which nothing in this repository sets -- so it was
        # True on every deployment, and the panel rendered a badge that could
        # not say NO. An unknown reported as a value is worse than an absence.
        return {
            "running": False,
            "jobs": [],
            "jobs_count": 0,
            "error": "Scheduler container unreachable or not running",
            "source": "local_fallback",
            "retrain_history_count": _physical_runs_or_none(),
        }

    # Local scheduler has jobs (shouldn't happen in app container, but handle it)
    # Same two corrections as the branch above: no asserted `enabled`, and runs
    # rather than rows. This one counted `RetrainLog` rows through a session it
    # never closed, which is the figure #199 point 10 exists to refuse -- the
    # closed loop writes two rows per cycle, so it reported itself at double.
    return {
        "running": scheduler.running,
        "jobs": jobs,
        "jobs_count": len(jobs),
        "source": "local_scheduler",
        "retrain_history_count": _physical_runs_or_none(),
    }


def _record_drift_check(status: str) -> None:
    """Publish the outcome of one closed-loop drift check.

    `status` is what `compute_drift` returned. `ok` is a measurement; the rest
    are the not-measured statuses, plus `unavailable` for a check that raised
    before it could answer. Exactly one status series reads 1 after each call,
    and the last-run timestamp moves whatever the outcome: a check that ran and
    measured nothing is still a check that ran.

    Called once per run, before the branches, so every outcome is published the
    same way. Without it the drift alert reads "unknown" as if nothing had
    happened.
    """
    label = "measured" if status == "ok" else status
    if label not in DRIFT_CHECK_STATUSES:
        label = "unavailable"
    for name in DRIFT_CHECK_STATUSES:
        sora_drift_check_status.labels(status=name).set(1.0 if name == label else 0.0)
    sora_drift_check_last_run.set(time.time())


def closed_loop_retrain(trigger_source="scheduler_closed_loop"):
    from app.locks import RedisLock
    lock = RedisLock(key="sora:lock:closed_loop", timeout=600)
    if not lock.acquire():
        logger.warning("Closed loop skipped: lock held")
        return {"status": "skipped", "reason": "lock_held"}
    try:
        from app.api.drift import NOT_MEASURED_STATUSES, compute_drift
        try:
            drift_result = compute_drift(window=50)
        except Exception:
            _record_drift_check("unavailable")
            raise
        _record_drift_check(drift_result.status)
        # `compute_drift`, not the HTTP handler: that one returns a Response on
        # the unavailable path, and this needs the value.
        #
        # A check that could not run is not "no drift". Treating it as one is
        # the defect the whole contract effort is about, and here it would mean
        # the closed loop silently declines to retrain whenever the KS test is
        # broken -- looking exactly like a healthy model.
        if drift_result.status == "unavailable":
            logger.warning(
                "Closed loop: drift check unavailable (%s), skipping retrain",
                drift_result.reason_code,
            )
            return {
                "status": "skipped",
                "drift_detected": None,
                "retrained": False,
                "reason": "drift_check_unavailable",
            }
        if drift_result.status in NOT_MEASURED_STATUSES:
            # Not a fault, and not a verdict either: there was not enough to
            # compute one. Reporting False here would assert that drift was
            # looked for and not found -- which `ModelDriftNotMeasured` exists
            # to forbid, and which this loop did until #274.
            #
            # Observed on production 2026-09-07 03:00:00Z: the daily run logged
            # "Closed loop: no drift, skipping retrain" while
            # `data/predictions_log.csv` did not exist.
            logger.info(
                "Closed loop: drift not measured (%s), skipping retrain",
                drift_result.status,
            )
            return {
                "status": "skipped",
                "drift_detected": None,
                "retrained": False,
                "reason": "drift_not_measured",
                "drift_status": drift_result.status,
            }

        drift_detected = bool(drift_result.drift_detected)
        if not drift_detected:
            logger.info("Closed loop: no drift, skipping retrain")
            return {"status": "ok", "drift_detected": False, "retrained": False, "reason": "drift_not_detected"}

        # The one place this counter moves (#266). It counts **measured**
        # drift, so the two branches above are deliberately silent: an
        # unavailable check is not "no drift", and "no drift" is not an event.
        #
        # Here rather than in `compute_drift`, because that function is also
        # called by a read-only endpoint -- counting there would make looking
        # at the drift page indistinguishable from drift occurring. Every path
        # that acts on a drift verdict goes through this function, so one
        # decision increments this once.
        #
        # A Grafana alert has been watching `increase(sora_drift_detected_total[5m]) > 0`
        # since before this line existed. Nothing incremented it, so it could
        # not fire.
        sora_drift_detected_total.inc()
        # The baseline is the model serving right now, read before the candidate
        # exists (#329). Not the newest retrain_log success row, which after a
        # rejection is the rejected candidate's own score.
        from app.model_source import serving_baseline
        baseline = serving_baseline()
        old_auc = baseline.auc
        from app.services.retraining import _do_retrain
        result = _do_retrain(min_samples=50, trigger_source=trigger_source)
        new_metrics = result.get("metrics", {}) if isinstance(result, dict) else {}
        new_auc = new_metrics.get("auc_roc") or new_metrics.get("roc_auc")
        # The decision itself lives in `app/promotion.py`, because this is not
        # the only caller that promotes. `POST /mlops/auto-retrain` applied a
        # strict subset of these refusals -- the degradation rule with no floor
        # under it -- so the same candidate got two different verdicts depending
        # on who triggered the run. The rules below are unchanged; they are just
        # no longer written twice (roadmap phase 5). gated_decision refuses when
        # the champion's score cannot be established, rather than comparing
        # against a stale training row (#329).
        from app.promotion import gated_decision
        decision = gated_decision(new_metrics, baseline)
        promoted = decision.promoted
        reject_reason = decision.reject_reason

        # Reporting stays here: the gate decides, the caller says so. At most one
        # refusal can fire -- each is guarded on the verdict so far -- so this
        # counts exactly one outcome per run, as it did when the checks were
        # inline.
        if not promoted:
            if sora_model_rejected_total: sora_model_rejected_total.inc()
            logger.warning("Closed loop: model REJECTED - %s", reject_reason)
        elif old_auc is not None and new_auc is not None:
            if sora_model_promoted_total: sora_model_promoted_total.inc()
            logger.info("Closed loop: model PROMOTED - AUC %.4f -> %.4f (delta=%+.4f)",
                        float(old_auc), float(new_auc),
                        float(new_auc) - float(old_auc))
        else:
            if sora_model_promoted_total: sora_model_promoted_total.inc()
            logger.info("Closed loop: model PROMOTED (no previous AUC to compare) - AUC %s",
                        f"{float(new_auc):.4f}" if new_auc is not None else "unrecorded")

        # The decision belongs to the run that produced the model, so it
        # carries that run's id rather than minting a second (#199 phase 2A).
        # Promotion is an act, not a record (#199 phase 4).
        #
        # Until now the model was already serving by the time this line ran --
        # `_do_retrain` assigned it into app.main before any gate had spoken, so
        # a rejection recorded a decision about an artefact that was answering
        # requests. The candidate now sits in runtime/staged/<run_id>/ and only
        # a pass reaches runtime/active/.
        #
        # A failure to activate does not turn a promotion into a rejection: the
        # gate said yes and that stays true. It is reported, and the previously
        # active model keeps serving, which is the safe end state.
        from app.model_loader import activate_promoted_candidate
        run_id = result.get("run_id") if isinstance(result, dict) else None
        activation_error = activate_promoted_candidate(run_id if promoted else None)

        log_id = _start_retrain_log(
            trigger_source=trigger_source, job_name="closed_loop",
            run_id=result.get("run_id") if isinstance(result, dict) else None,
        )
        _finish_retrain_log(
            log_id=log_id,
            promotion_status="promoted" if promoted else "rejected",
            failure_reason=reject_reason,
            message="Closed loop: %s" % ("promoted" if promoted else "rejected"),
            metrics={"old_auc": float(old_auc) if old_auc else None, "new_auc": float(new_auc) if new_auc else None, "promoted": promoted, "reject_reason": reject_reason},
        )
        return {"status": "ok", "drift_detected": True, "retrained": True, "promoted": promoted,
                "activated": bool(promoted and run_id and activation_error is None),
                "activation_error": activation_error, "old_auc": float(old_auc) if old_auc else None, "new_auc": float(new_auc) if new_auc else None, "reject_reason": reject_reason}
    except Exception as e:
        logger.exception("Closed loop failed: %s", e)
        return {"status": "error", "error": str(e)}
    finally:
        lock.release()


def full_pipeline_run(trigger_source="full_pipeline", force: bool = False):
    """
    Complete MLOps pipeline: refresh → drift → retrain → AUC validate → promote/reject.
    """
    from app.locks import RedisLock
    lock = RedisLock(key="sora:lock:full_pipeline", timeout=900)
    if not lock.acquire() and not force:
        logger.warning("Full pipeline skipped: lock held")
        return {"status": "skipped", "reason": "lock_held"}
    try:
        if sora_full_pipeline_total: sora_full_pipeline_total.labels(status="started").inc()
        logger.info("Full pipeline: step 1 — refresh external data")
        refresh_result = {}
        try:
            from app.external_data import refresh_live_data
            refresh_result = refresh_live_data(trigger_source=trigger_source) or {}
        except Exception as e:
            logger.warning("Full pipeline: refresh failed (%s), continuing", e)
            refresh_result = {"status": "error", "error": str(e)}

        logger.info("Full pipeline: step 2 — closed loop (drift → retrain → validate)")
        loop_result = closed_loop_retrain(trigger_source=trigger_source)

        return {
            "status": "ok",
            "pipeline": "full",
            "refresh_result": refresh_result,
            "closed_loop_result": loop_result,
        }
    except Exception as e:
        logger.exception("Full pipeline failed: %s", e)
        return {"status": "error", "error": str(e)}
    finally:
        lock.release()


def scheduled_run_ingesters():
    """Run all registered ingesters (Rosstat, Sber/VEB).

    OpenAQ and Open-Meteo are intentionally excluded: they are owned solely by
    their hourly scheduled_openaq_ingestion/scheduled_openmeteo_ingestion jobs.
    """
    from app.locks import RedisLock
    lock = RedisLock(key="sora:lock:ingesters", timeout=600)
    if not lock.acquire():
        logger.warning("Ingesters skipped: lock held")
        return {"status": "skipped", "reason": "lock_held"}
    try:
        from app.ingesters.runner import run_all_ingesters_sync
        result = run_all_ingesters_sync()
        logger.info("Ingesters done: %s signals", result.get("total_signals"))
        return result
    except Exception as e:
        logger.exception("Ingesters failed: %s", e)
        return {"status": "error", "error": str(e)}
    finally:
        lock.release()


#: The metrics this job trains, named once. The loop used to carry the list
#: inline while the session it read through was closed above it (#127).
PRETRAIN_METRICS = ("score", "prob", "co2_reduction")


def scheduled_pretrain_forecast_models():
    """Pre-train forecast models and warm the cache.

    Runs every 6 hours. Trains ensemble model on the latest evaluation data
    for each metric, storing fitted models in the forecast cache so API
    requests get instant responses.

    Also calculates and logs MAE/RMSE metrics to database for monitoring.
    """
    from app.locks import RedisLock
    lock = RedisLock(key="sora:lock:forecast_pretrain", timeout=300)
    if not lock.acquire():
        logger.warning("Forecast pretrain skipped: lock held")
        return {"status": "skipped"}
    try:
        import pandas as pd
        import numpy as np
        from app.database import SessionLocal, Evaluation, ForecastModelMetrics
        from app.services.forecasting import ModelRegistry, forecast_cache
        from sklearn.metrics import mean_absolute_error, mean_squared_error, r2_score
        from datetime import datetime

        # Read everything training needs, then close the read transaction
        # before any model is fitted (#127).
        #
        # This used to close the session and go on using it: `db.close()` in a
        # finally, then `load_time_series(db, ...)` once per metric in the loop
        # below. A closed SQLAlchemy Session does not raise -- it acquires a
        # fresh connection and opens a new transaction -- and the reference was
        # then lost when `db` was rebound inside the loop, so nothing ever
        # ended them. Three metrics, three server connections held out of
        # pgbouncer's pool for the life of the process.
        #
        # The `finally: db.close()` sitting right above the loop is what made
        # that invisible on reading, which is why the shape being removed is
        # the rebinding, not only the missing close.
        #
        # One session for the whole function would fix the lost reference and
        # replace it with a read transaction held open across LSTM and Prophet
        # training. Reading is separated from training instead.
        from app.services.forecasting.data_loader import InvalidSeriesValue, load_time_series

        with SessionLocal() as read_db:
            # The precheck counts what the loader will read: public rows. A
            # count over every row would let pilot saves make an insufficient
            # public series look trainable (app/project_access.py).
            from app.project_access import shared_data_predicate
            rows = (read_db.query(Evaluation).filter(shared_data_predicate(Evaluation))
                    .order_by(Evaluation.created_at.asc()).all())

            if not rows or len(rows) < 10:
                logger.info("Forecast pretrain: insufficient data (%d rows)", len(rows) if rows else 0)
                return {"status": "skipped", "reason": "insufficient_data"}

            series_by_metric = {}
            invalid_metrics = []
            for metric_name in PRETRAIN_METRICS:
                try:
                    series_by_metric[metric_name] = load_time_series(read_db, metric_name)
                except InvalidSeriesValue:
                    # An invalid source must not enter any fit or suppress other metrics.
                    invalid_metrics.append(metric_name)
                    logger.warning("Forecast pretrain: unsupported input scale for %s", metric_name)
        # Read transaction closed. Nothing below holds a database connection
        # while a model is being fitted.

        metrics_trained = []

        for metric_name, df in series_by_metric.items():
            if len(df) < 3:
                continue

            try:
                start_time = time.time()

                # Split data for validation (80/20 train/test)
                train_size = int(len(df) * 0.8)
                train_df = df.iloc[:train_size]
                test_df = df.iloc[train_size:]

                # Train on full dataset for production
                forecaster = ModelRegistry.get("ensemble")
                forecaster.fit(df, target_col="y")

                # Calculate metrics on test set if we have enough data
                mae_val, rmse_val, r2_val, mape_val = None, None, None, None
                if len(test_df) >= 3:
                    # Predict on test set
                    test_predictions = []
                    for idx, row in test_df.iterrows():
                        # Use train data up to this point for prediction
                        hist_df = df[df['ds'] < row['ds']]
                        if len(hist_df) >= 3:
                            temp_forecaster = ModelRegistry.get("ensemble")
                            temp_forecaster.fit(hist_df, target_col="y")
                            pred = temp_forecaster.predict(horizon=1)
                            # pred is a ForecastResult object with .yhat list attribute
                            if pred and hasattr(pred, 'yhat') and len(pred.yhat) > 0:
                                test_predictions.append(pred.yhat[0])
                            elif pred and isinstance(pred, list) and len(pred) > 0:
                                # Fallback for old-style list response
                                test_predictions.append(pred[0]['yhat'])
                            else:
                                test_predictions.append(np.nan)

                    # Calculate metrics if we have predictions
                    if len(test_predictions) == len(test_df) and not all(np.isnan(test_predictions)):
                        y_true = test_df['y'].values
                        y_pred = np.array(test_predictions)

                        # Remove NaN predictions
                        valid_mask = ~np.isnan(y_pred)
                        y_true_clean = y_true[valid_mask]
                        y_pred_clean = y_pred[valid_mask]

                        if len(y_true_clean) > 0:
                            mae_val = mean_absolute_error(y_true_clean, y_pred_clean)
                            rmse_val = np.sqrt(mean_squared_error(y_true_clean, y_pred_clean))
                            r2_val = r2_score(y_true_clean, y_pred_clean)

                            # MAPE (avoid division by zero)
                            non_zero_mask = y_true_clean != 0
                            if non_zero_mask.sum() > 0:
                                mape_val = np.mean(np.abs((y_true_clean[non_zero_mask] - y_pred_clean[non_zero_mask]) / y_true_clean[non_zero_mask])) * 100

                training_duration = time.time() - start_time

                # Store in cache
                forecast_cache.store_fitted_model("ensemble", metric_name, df, forecaster, ttl=21600)

                # Log metrics to database: one short write transaction per
                # metric, opened after training rather than around it.
                #
                # Per-metric rather than one write for all three, deliberately:
                # today a failure on the third model leaves the first two
                # already committed, and collapsing them into a single
                # transaction would roll those back. That is a behaviour
                # change, and this fix is about a leaked connection.
                with SessionLocal.begin() as write_db:
                    metric_log = ForecastModelMetrics(
                        trained_at=datetime.utcnow(),
                        metric_name=metric_name,
                        model_type="ensemble",
                        train_samples=len(train_df) if len(test_df) >= 3 else len(df),
                        test_samples=len(test_df) if len(test_df) >= 3 else None,
                        mae=float(mae_val) if mae_val is not None else None,
                        rmse=float(rmse_val) if rmse_val is not None else None,
                        mape=float(mape_val) if mape_val is not None else None,
                        r2_score=float(r2_val) if r2_val is not None else None,
                        training_duration_sec=training_duration,
                        trigger_source="auto_scheduler",
                        status="success"
                    )
                    write_db.add(metric_log)

                # Update Prometheus metrics
                from app.prom_metrics import sora_forecast_mae, sora_forecast_rmse, sora_forecast_r2, sora_forecast_mape
                if mae_val is not None:
                    sora_forecast_mae.labels(metric=metric_name, model="ensemble").set(mae_val)
                if rmse_val is not None:
                    sora_forecast_rmse.labels(metric=metric_name, model="ensemble").set(rmse_val)
                if r2_val is not None:
                    sora_forecast_r2.labels(metric=metric_name, model="ensemble").set(r2_val)
                if mape_val is not None:
                    sora_forecast_mape.labels(metric=metric_name, model="ensemble").set(mape_val)

                metrics_trained.append(metric_name)
                logger.info(
                    "Forecast pretrain: ensemble/%s fitted (%d rows) - MAE=%.3f, RMSE=%.3f, R²=%.3f",
                    metric_name, len(df),
                    mae_val if mae_val is not None else -1,
                    rmse_val if rmse_val is not None else -1,
                    r2_val if r2_val is not None else -1
                )
            except Exception as e:
                logger.warning("Forecast pretrain failed for %s: %s", metric_name, e)

                # Log failure to database, in its own short transaction.
                #
                # This path closed its session correctly and still rebound
                # `db` inside the loop -- the shape that hid the leak on the
                # success path (#127). Converted with it so the name cannot
                # come back into the loop by either route.
                try:
                    with SessionLocal.begin() as write_db:
                        write_db.add(ForecastModelMetrics(
                            trained_at=datetime.utcnow(),
                            metric_name=metric_name,
                            model_type="ensemble",
                            train_samples=len(df) if 'df' in locals() else 0,
                            trigger_source="auto_scheduler",
                            status="failed",
                            error_message=str(e)[:500]
                        ))
                except Exception:
                    pass  # Don't fail if logging fails

        result = {"status": "ok", "metrics_trained": metrics_trained}
        if invalid_metrics:
            result["status"] = "partial" if metrics_trained else "error"
            result["invalid_metrics"] = invalid_metrics
        logger.info("Forecast pretrain complete: %s", result)
        return result
    except Exception as e:
        logger.exception("Forecast pretrain failed: %s", e)
        return {"status": "error", "error": str(e)}
    finally:
        lock.release()


#: The target the M3 declaration names, and the only one the §7 clock runs on.
#: Not configurable here on purpose: a job that watched a different series than
#: the one the clock counts would report healthy accumulation of the wrong
#: thing. docs/M3_FORECAST_DECLARATION.md §1.
COVERAGE_WATCH = ("openmeteo", "temperature")

#: Thirty days, matching the endpoint's default. The §7 windows are longer, but
#: a gauge is a current-state reading: what matters is whether a dip happened
#: recently enough to still be actionable, and the durable record of older ones
#: is the table itself.
COVERAGE_WATCH_DAYS = 30


def scheduled_observation_coverage():
    """Publish how many point-days fell below the M3 coverage floor.

    docs/WHERE_THE_PROJECT_STANDS.md §3A calls this the highest-value work while
    no forecasting result can be evidential: a day under 80% coverage is a day
    the §7 gate cannot use, so a quiet dip moves the earliest evidential date --
    and the clock has been running since 2026-10-11.

    The count already existed at `/api/v1/infra/observations/coverage`. What did
    not exist was anyone reading it: measured 2026-09-19, no Grafana alert or
    panel mentioned coverage, no gauge was declared, and nothing called the
    endpoint. An admin endpoint nobody calls reports a dip to nobody.

    Through `app.services.observation_coverage.coverage_report`, which the API
    route also calls, not a copy of its query. That SQL
    decides whether a day counts and has already been corrected once, from
    counting rows to counting hours (#179, amendment 1.3); a second copy would
    have gone on answering the old way while the endpoint answered the new one.

    The count is over the expected grid: every UTC day in the window crossed with
    every declared point due that day. A point that supplied no rows for a whole
    day is a gap. The gauge name says `gap_days`, but the unit is point-days --
    one point silent for one day is one gap. The denominator gauges are published
    beside it, so a zero reads as "nothing fell short over N days and M points"
    rather than "nothing was looked at".

    If the report cannot be computed (no declared points, or the database fails),
    the gauges are left as they were and the timestamp below is not advanced. A
    gauge keeps its last value, so the timestamp is what would let a staleness
    check notice a scheduler that has stopped succeeding. That check is not part
    of this change; it is in the separate Grafana alert work.
    """
    from app.services.observation_coverage import M3_CLOCK_START, coverage_report

    source, indicator = COVERAGE_WATCH
    try:
        # Counted from the M3 clock, not from thirty days back: a day before the
        # clock is not one the gate uses, and a rolling window kept reporting the
        # restored deployment's first four-hour day until it aged out.
        report = coverage_report(
            source=source, indicator=indicator, days=COVERAGE_WATCH_DAYS,
            not_before=M3_CLOCK_START)
    except Exception as e:
        # Left unset rather than published as zero. A zero written here would be
        # indistinguishable from a healthy window, which is the failure this job
        # exists to prevent rather than to commit.
        logger.warning("Observation coverage check failed: %s", e)
        return {"status": "error", "error": str(e)}

    labels = {"source": source, "indicator": indicator}
    sora_observation_coverage_gap_days.labels(**labels).set(report.gap_count)
    sora_observation_coverage_days_examined.labels(**labels).set(
        report.days_examined)
    sora_observation_coverage_points_examined.labels(**labels).set(
        report.points_examined)
    sora_observation_coverage_last_success_timestamp_seconds.labels(**labels).set(
        time.time())

    if report.gap_count:
        logger.warning(
            "M3 coverage: %d point-day(s) below %d observations of %d, across "
            "%d day(s) and %d point(s) of %s:%s",
            report.gap_count, report.required_per_day, 24,
            report.days_examined, report.points_examined, source, indicator,
        )

    return {
        "status": "ok",
        "gap_count": report.gap_count,
        "days_examined": report.days_examined,
        "points_examined": report.points_examined,
    }


def refresh_forecast_metrics():
    """Keep Prometheus forecast metrics fresh for Grafana dashboard.

    Calls the LSTM status endpoint, whose handler sets three gauges as a side
    effect: sora_forecast_samples_total, sora_forecast_lstm_active and
    sora_forecast_days_remaining.

    They surface at **/metrics**, served from the prometheus_client registry by
    Instrumentator, and that is what Prometheus scrapes. This docstring used to
    name `/metrics/prometheus`, which returns 404 -- measured. The platform has
    two endpoints that look alike and are not:

        /metrics                    the real registry, 21 sora_* series
        /api/v1/metrics/prometheus  13 lines assembled by hand from an
                                    in-process dict, carrying none of the 22
                                    metrics declared in app/prom_metrics.py
        /metrics/prometheus         does not exist

    Checking the wrong one is how these gauges appeared to be missing after
    #93 fixed the call that sets them. See #94.
    """
    import requests

    try:
        response = requests.get(
            f"{backend_base_url()}/api/v1/lstm-status", timeout=10)

        if response.status_code == 200:
            data = response.json()
            logger.info(
                f"Forecast metrics refreshed via backend: "
                f"samples={data.get('samples')}, "
                f"lstm_active={data.get('active')}, "
                f"days_remaining={data.get('days_remaining')}"
            )
        else:
            logger.warning(f"LSTM status endpoint returned {response.status_code}")

    # A backend that is restarting, or a name that does not resolve, is not a
    # programming error, and a full traceback every 30 seconds is how a log
    # stops being read. Named separately so an unexpected failure still gets
    # its stack.
    except requests.exceptions.RequestException as e:
        logger.warning(
            "Forecast metrics refresh could not reach %s: %s",
            backend_base_url(), e)
    except Exception as e:
        logger.error(f"Failed to refresh forecast metrics: {e}", exc_info=True)


def init_scheduler(start: bool = True):
    """Register the scheduled jobs, and start the scheduler unless start=False.

    The ingestion jobs are given next_run_time=now below, so simply starting the
    scheduler fires live upstream requests immediately. Tests that only need to
    assert job registration pass start=False.
    """
    if not should_run_scheduler():
        logger.info("RUN_SCHEDULER is false, scheduler will not be started in this process")
        return

    """Call from app startup."""
    if os.getenv("SORA_SCHEDULER", "1") != "1":
        logger.info("Scheduler disabled by SORA_SCHEDULER")
        return

    if scheduler.running:
        logger.info("Scheduler already running, skipping duplicate init")
        return

    scheduler.add_job(
        closed_loop_retrain,
        CronTrigger(hour=3, minute=0),
        id="auto_closed_loop_daily",
        name="Daily closed-loop: drift -> retrain -> validate at 03:00 UTC",
        replace_existing=True,
    )

    scheduler.add_job(
        scheduled_refresh_external_data,
        IntervalTrigger(hours=6),
        id="auto_refresh_external_data",
        name="Refresh external ESG data every 6h",
        replace_existing=True,
    )

    scheduler.add_job(
        full_pipeline_run,
        CronTrigger(day_of_week="sun", hour=3, minute=30),
        kwargs={"trigger_source": "auto_full_pipeline_weekly"},
        id="auto_full_pipeline_weekly",
        name="Weekly full pipeline: refresh -> drift -> retrain -> validate at Sun 03:30 UTC",
        replace_existing=True,
    )


    scheduler.add_job(
        scheduled_run_ingesters,
        IntervalTrigger(hours=24),
        id="auto_run_ingesters",
        name="Run all ingesters every 24h",
        replace_existing=True,
    )

    scheduler.add_job(
        scheduled_pretrain_forecast_models,
        IntervalTrigger(hours=6),
        id="auto_pretrain_forecast",
        name="Pre-train forecast models every 6h",
        replace_existing=True,
    )

    scheduler.add_job(
        refresh_forecast_metrics,
        IntervalTrigger(seconds=30),
        id="refresh_forecast_metrics",
        name="Refresh Prometheus forecast metrics every 30s",
        replace_existing=True,
    )

    # Fifteen minutes, not thirty seconds: the value can only change once a day,
    # because the endpoint excludes today as incomplete by construction. The
    # interval is short anyway because these are labelled gauges -- no series
    # exists until the first set, and a restart empties the registry, so the
    # interval is also how long after a deployment an alert on them cannot fire.
    # That window is the #284 defect in miniature, and fifteen minutes is the
    # price of keeping it small for a read-only query.
    scheduler.add_job(
        scheduled_observation_coverage,
        IntervalTrigger(minutes=15),
        id="auto_observation_coverage",
        name="Publish M3 observation coverage every 15m",
        replace_existing=True,
    )

    # Environmental crisis detection — stood down by default.
    #
    # This detector queries region_signals for OpenAQ metric names. Nothing has
    # written to that table since the ingester runner moved to
    # environmental_observations on 2026-07-30 (#116), and OpenAQ itself was
    # stood down because its stations stopped reporting in September 2017 (#57).
    # The job structurally finds zero violations on every run and only logs.
    #
    # Not registered rather than registered-and-skipping: a job that exists and
    # does nothing still shows up as scheduled. Re-enabling needs
    # SORA_CRISIS_DETECTION_ENABLED and a source that actually writes the
    # metrics this detector reads.
    try:
        from app.services.crisis_detector import (
            detect_crises,
            crisis_detection_scheduling_refusal,
        )
        from app.database import SessionLocal as _SL

        _crisis_refusal = crisis_detection_scheduling_refusal()
        if _crisis_refusal is None:
            def _scheduled_crisis_detection():
                db = _SL()
                try:
                    count = detect_crises(db)
                    logger.info("Crisis detection: %d violations found", count)
                except Exception:
                    logger.exception("Crisis detection failed")
                finally:
                    db.close()

            scheduler.add_job(
                _scheduled_crisis_detection,
                IntervalTrigger(hours=6),
                id="auto_crisis_detection",
                name="Detect environmental crises every 6h",
                replace_existing=True,
            )
            logger.info("Crisis detection job scheduled (every 6h)")
        else:
            logger.info(
                "crisis detection not scheduled: %s "
                "(set SORA_CRISIS_DETECTION_ENABLED=true to override)",
                _crisis_refusal,
            )
    except ImportError:
        logger.warning("crisis_detector not available, skipping job")

    # Environmental data ingestion jobs (Phase 1 Step 5)
    try:
        from app.services.environmental.scheduler_jobs import (
            scheduled_openaq_ingestion,
            scheduled_openmeteo_ingestion,
            scheduled_openmeteo_air_quality_ingestion,
            scheduled_source_health_check,
            scheduled_data_quality_aggregation,
        )

        # OpenAQ air quality ingestion -- stood down by default (#57).
        #
        # Every station within 25km of the 21 declared regions stopped
        # reporting in September 2017, measured with a working key and HTTP
        # 200 throughout. Scheduling it spends 21 requests an hour to produce
        # nothing: measured on production over 2026-08-04..08, 24 runs a day,
        # every one degraded. A warning that is normal every hour is not a
        # warning.
        #
        # The job is not registered rather than registered-and-skipping: a job
        # that exists and does nothing still shows up as a scheduled job.
        # Re-enabling needs SORA_OPENAQ_ENABLED and the condition recorded in
        # SOURCE_REGISTER["openaq"].reenable_condition -- the flag alone does
        # not make the stations report.
        from app.ingesters.source_register import (
            openaq_enabled, openaq_scheduling_refusal,
        )

        _openaq_refusal = openaq_scheduling_refusal()
        if _openaq_refusal is None:
            scheduler.add_job(
                scheduled_openaq_ingestion,
                IntervalTrigger(hours=1),
                id="auto_openaq_ingestion",
                name="Ingest OpenAQ air quality data every 1h",
                replace_existing=True,
            )
        elif _openaq_refusal == "enabled_without_api_key":
            # Loud: the operator asked for this source and cannot get it.
            # Registering anyway would schedule a fetch that returns an empty
            # list before it calls anything -- the same empty hourly run the
            # flag exists to stop, one layer down.
            logger.warning(
                "openaq ingestion not scheduled: SORA_OPENAQ_ENABLED is set "
                "but OPENAQ_API_KEY is missing or blank; set the key or unset "
                "the flag (see #57)"
            )
        else:
            logger.info(
                "openaq ingestion not scheduled: %s "
                "(set SORA_OPENAQ_ENABLED=true to override; see #57)",
                _openaq_refusal,
            )

        # Open-Meteo weather ingestion (every 1 hour)
        scheduler.add_job(
            scheduled_openmeteo_ingestion,
            IntervalTrigger(hours=1),
            id="auto_openmeteo_ingestion",
            name="Ingest Open-Meteo weather data every 1h",
            replace_existing=True,
        )

        # Open-Meteo air quality (every 1 hour), alongside OpenAQ rather than
        # instead of it. OpenAQ's stations for these regions stopped reporting in
        # September 2017, so it has produced nothing across hundreds of runs
        # (#56, #57) -- but retiring it before the two have been compared on real
        # production data swaps one gap for another that nobody has looked at.
        #
        # These values are modelled (CAMS reanalysis), not measured, and every
        # row says so. That is the honest cost of having data where the
        # instruments are dead.
        scheduler.add_job(
            scheduled_openmeteo_air_quality_ingestion,
            IntervalTrigger(hours=1),
            id="auto_openmeteo_air_quality_ingestion",
            name="Ingest Open-Meteo air quality data every 1h",
            replace_existing=True,
        )

        # Source health check (every 15 minutes)
        scheduler.add_job(
            scheduled_source_health_check,
            IntervalTrigger(minutes=15),
            id="auto_source_health_check",
            name="Check environmental source health every 15m",
            replace_existing=True,
        )

        # Data quality aggregation (every 1 hour)
        scheduler.add_job(
            scheduled_data_quality_aggregation,
            IntervalTrigger(hours=1),
            id="auto_data_quality_aggregation",
            name="Aggregate data quality metrics every 1h",
            replace_existing=True,
        )

        logger.info("Environmental ingestion jobs scheduled: OpenAQ (1h), Open-Meteo (1h), health (15m), quality (1h)")
    except ImportError as e:
        logger.warning("Environmental scheduler jobs not available: %s", e)

    from datetime import datetime, timezone
    _now = datetime.now(timezone.utc)
    for _jid in RUN_IMMEDIATELY_ON_STARTUP:
        try:
            scheduler.modify_job(_jid, next_run_time=_now)
            logger.info("Job %s scheduled to run immediately on startup", _jid)
        except Exception as e:
            logger.warning("Could not set immediate run for %s: %s", _jid, e)
    if not start:
        logger.info(
            "Scheduler jobs registered without starting: %s",
            [job.id for job in scheduler.get_jobs()],
        )
        return

    scheduler.start()
    logger.info(
        "Scheduler started with %d jobs: %s",
        len(scheduler.get_jobs()),
        [job.id for job in scheduler.get_jobs()],
    )


def shutdown_scheduler():
    if scheduler.running:
        scheduler.shutdown(wait=False)
        logger.info("Scheduler shut down")