"""Saving an evaluation: the `evaluations` row and its `predictions_log` row,
together or not at all.

This is the only writer of `predictions_log`. It used to be
`app.main.log_prediction`, which opened its own session, committed on its own
and swallowed every exception, while `/evaluate` committed the `Evaluation` in a
second session afterwards. A failure between the two left a log row with no
evaluation, and a failure inside the first was a line in a log file while the
response went out as though nothing had happened.

Now both rows are added to one session, flushed, and committed once. The
caller is told `saved` only after that commit returns; an exception propagates
and the route answers 503. Retrying a request that timed out after the commit
saves a second evaluation -- idempotency is not part of this.

Both rows carry the same owner and `data_scope = 'pilot'`. The owner is the
signed-in caller and nothing else: this module takes it as an argument from the
route, which takes it from the verified token, never from the request body.
"""
import uuid
from copy import deepcopy
import sqlalchemy as sa
from datetime import datetime, timezone

from app import database
from app.database import Evaluation, PredictionLog, User
from app.project_access import PILOT


def prediction_log_row(*, endpoint, project, result, latency_ms, model_version,
                       threshold, owner_user_id, data_scope):
    """The `predictions_log` row for one evaluation. Builds; does not write.

    `probability` is the champion's figure, as a percentage: `calculate_esg`
    returns it as `success_probability` and has no `probability` key, so the
    fallback is the value that is actually used. `prediction` applies the
    serving threshold, which is a fraction.
    """
    probability = result.get("probability") or result.get("success_probability")
    prediction = None
    if probability is not None:
        prediction = 1 if (probability / 100.0) >= threshold else 0
    return PredictionLog(
        endpoint=endpoint,
        budget=project.budget,
        co2_reduction=project.co2_reduction,
        social_impact=project.social_impact,
        duration_months=project.duration_months,
        category=getattr(project, "category", None),
        region=getattr(project, "region", None),
        prediction=prediction,
        probability=probability,
        esg_total_score=result.get("total_score"),
        latency_ms=latency_ms,
        model_version=model_version,
        owner_user_id=owner_user_id,
        data_scope=data_scope,
    )


def evaluation_row(*, project, result, recommendation, region_name, lat, lon,
                   owner_user_id, data_scope, calculation_provenance):
    saved_at = datetime.now(timezone.utc)
    return Evaluation(
        name=project.name,
        budget=project.budget,
        co2_reduction=project.co2_reduction,
        social_impact=project.social_impact,
        duration_months=project.duration_months,
        total_score=result["total_score"],
        environment_score=result["environment_score"],
        social_score=result["social_score"],
        economic_score=result["economic_score"],
        success_probability=result["success_probability"],
        recommendation=recommendation,
        risk_level=result["risk_level"],
        created_at=saved_at.astimezone().replace(tzinfo=None),
        saved_at_utc=saved_at,
        calculation_provenance=calculation_provenance,
        region=region_name,
        lat=lat,
        lon=lon,
        owner_user_id=owner_user_id,
        data_scope=data_scope,
    )


class EvaluationOwnerUnavailable(ValueError):
    """The owner was blocked or lost saving rights before this transaction."""


class EvaluationSourceNotFound(ValueError):
    """The selected source does not exist in this saving account's scope."""


def save_evaluation(*, owner_user_id: uuid.UUID, project, result, recommendation,
                    region_name, lat, lon, latency_ms, model_version, threshold,
                    calculation_provenance,
                    source_evaluation_id=None, session_factory=None) -> int:
    """Write both rows in one transaction and return the evaluation's id.

    Raises whatever the database raised; nothing is caught here. A partial
    save is impossible by construction, and a failed one must not be reported
    as saved.
    """
    if owner_user_id is None:
        # The CHECK would refuse it too; this says why before the database has
        # to.
        raise ValueError("a saved evaluation needs an owner")
    if not isinstance(calculation_provenance, dict) or calculation_provenance.get("schema_version") != 1:
        raise ValueError("a saved evaluation needs versioned calculation provenance")
    if source_evaluation_id is not None and (type(source_evaluation_id) is not int or source_evaluation_id <= 0):
        raise ValueError("a variant needs a positive source evaluation id")
    snapshot = deepcopy(calculation_provenance)
    # Only this transaction may establish a source; never inherit a marker
    # from a caller's reused snapshot.
    snapshot.pop("variant_of", None)
    # Looked up per call rather than bound at import, so the session factory
    # in force is the one the application is using now.
    factory = session_factory or database.SessionLocal
    with factory() as session:
        try:
            if session.get_bind().dialect.name == 'sqlite':
                session.execute(sa.text('BEGIN IMMEDIATE'))
            owner = session.execute(sa.select(User.id).where(
                User.id == owner_user_id, User.is_blocked.is_(False),
                User.role.in_(['specialist', 'admin'])
            ).with_for_update(read=True)).scalar_one_or_none()
            if owner is None:
                raise EvaluationOwnerUnavailable('Owner cannot save evaluations')
            if source_evaluation_id is not None:
                # No service-role bypass: even administrators may only derive
                # a saved variant from an evaluation they themselves own.
                # Read only id/ownership, not the parent's private assessment.
                # PostgreSQL keeps a delete from racing this save's FK insert.
                source = session.execute(
                    sa.select(Evaluation.id).where(
                        Evaluation.id == source_evaluation_id,
                        Evaluation.owner_user_id == owner_user_id,
                        Evaluation.data_scope == PILOT,
                    ).with_for_update(read=True, key_share=True)
                ).scalar_one_or_none()
                if source is None:
                    raise EvaluationSourceNotFound("Source evaluation not found or not available")
                snapshot["variant_of"] = {"evaluation_id": source}
            evaluation = evaluation_row(
                project=project, result=result, recommendation=recommendation,
                region_name=region_name, lat=lat, lon=lon,
                owner_user_id=owner_user_id, data_scope=PILOT,
                calculation_provenance=snapshot)
            evaluation.source_evaluation_id = source_evaluation_id
            log_row = prediction_log_row(
                endpoint="evaluate", project=project, result=result,
                latency_ms=latency_ms, model_version=model_version,
                threshold=threshold, owner_user_id=owner_user_id, data_scope=PILOT)
            session.add(evaluation)
            session.add(log_row)
            session.flush()
            evaluation_id = int(evaluation.id)
            session.commit()
        except BaseException:
            session.rollback()
            raise
    return evaluation_id
