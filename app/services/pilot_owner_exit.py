"""Maintenance-only owner cleanup. No HTTP endpoint or automatic retention.

Call plan first (expected_plan=None); applying requires that exact plan.
Archives, exports, accounts and durable audit are deliberately retained.
"""
import hashlib
import json
import uuid
import sqlalchemy as sa
from app.database import Evaluation, PredictionLog, User, ProjectAccessEvent, ProjectAccessTarget


class ExitRefused(ValueError):
    pass


def owner_data_exit(session_factory, *, actor_id, owner_id, expected_plan=None):
    actor_id, owner_id = uuid.UUID(str(actor_id)), uuid.UUID(str(owner_id))
    if actor_id == owner_id:
        raise ExitRefused('operator cannot remove their own data')
    with session_factory() as session:
        try:
            dialect = session.get_bind().dialect.name
            if dialect == 'sqlite':
                session.execute(sa.text('BEGIN IMMEDIATE'))
            elif dialect == 'postgresql':
                # Short maintenance transaction. Blocks writers, including an
                # already-authorized save racing account blocking; not readers.
                session.execute(sa.text("SET LOCAL lock_timeout = '5s'"))
                session.execute(sa.text("SET LOCAL statement_timeout = '60s'"))
                session.execute(sa.text('LOCK TABLE users, evaluations, predictions_log IN SHARE ROW EXCLUSIVE MODE'))
            else:
                raise ExitRefused('unsupported database')
            actor, owner = session.get(User, actor_id), session.get(User, owner_id)
            if actor is None or actor.role != 'admin' or actor.is_blocked:
                raise ExitRefused('active administrator required')
            if owner is None or owner.role != 'specialist' or not owner.is_blocked:
                raise ExitRefused('blocked specialist required')
            tables = {'evaluation': Evaluation, 'prediction_log': PredictionLog}
            ids = {kind: session.execute(sa.select(model.id).where(
                model.owner_user_id == owner_id, model.data_scope == 'pilot'
            ).order_by(model.id)).scalars().all() for kind, model in tables.items()}
            plan = {'schema_version': 1, 'actor_id': str(actor_id), 'owner_id': str(owner_id),
                    'token_version': owner.token_version, 'ids': ids,
                    'retained': ['account', 'audit', 'encrypted_archives', 'downloaded_exports']}
            digest = hashlib.sha256(json.dumps(plan, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
            plan['sha256'] = digest
            if expected_plan is None:
                session.rollback()
                return plan
            if json.dumps(expected_plan, sort_keys=True, allow_nan=False) != json.dumps(plan, sort_keys=True, allow_nan=False):
                raise ExitRefused('plan changed; review a fresh plan')
            if ids['evaluation']:
                foreign_child = session.execute(sa.select(Evaluation.id).where(
                    Evaluation.source_evaluation_id.in_(ids['evaluation']),
                    ~Evaluation.id.in_(ids['evaluation'])
                ).limit(1)).first()
                if foreign_child:
                    raise ExitRefused('another scope references this owner; review required')
            event_id = uuid.uuid4()
            session.add(ProjectAccessEvent(
                id=event_id, actor_user_id=actor_id, actor_username=actor.username,
                actor_role=actor.role, action='delete', method='OPERATOR',
                route_template='maintenance/pilot-owner-data-exit', status_code=200,
                outcome='ok', affected_count=sum(map(len, ids.values())),
                filters={'owner_user_id': str(owner_id), 'data_scope': 'pilot', 'plan_sha256': digest},
                reason='Reviewed blocked-specialist active-data exit; archives and audit retained'))
            # Flush the audit event first; a later failure rolls everything back.
            session.flush()
            for kind in ('prediction_log', 'evaluation'):
                model = tables[kind]
                deleted = session.execute(sa.delete(model).where(
                    model.owner_user_id == owner_id, model.data_scope == 'pilot',
                    model.id.in_(ids[kind])
                ).returning(model.id)).scalars().all()
                if sorted(deleted) != ids[kind]:
                    raise ExitRefused('selection changed')
                for row_id in deleted:
                    session.add(ProjectAccessTarget(event_id=event_id, resource_type=kind,
                        resource_id=row_id, owner_user_id=owner_id, data_scope='pilot', effect='deleted'))
            session.commit()
            return {'applied': True, 'plan_sha256': digest, 'audit_event_id': str(event_id),
                    'deleted': {kind: len(values) for kind, values in ids.items()},
                    'full_erasure': False}
        except BaseException:
            session.rollback()
            raise


def _reviewed_plan(plan):
    """Validate the existing plan format without coercing booleans to IDs."""
    keys = {'schema_version', 'actor_id', 'owner_id', 'token_version', 'ids', 'retained', 'sha256'}
    if not isinstance(plan, dict) or set(plan) != keys or type(plan['schema_version']) is not int or plan['schema_version'] != 1:
        raise ExitRefused('invalid plan schema')
    if not isinstance(plan['actor_id'], str) or not isinstance(plan['owner_id'], str):
        raise ExitRefused('invalid plan identity')
    try:
        actor, owner = uuid.UUID(plan['actor_id']), uuid.UUID(plan['owner_id'])
    except ValueError as exc:
        raise ExitRefused('invalid plan identity') from exc
    if str(actor) != plan['actor_id'] or str(owner) != plan['owner_id'] or actor == owner:
        raise ExitRefused('invalid plan identity')
    if type(plan['token_version']) is not int or plan['token_version'] < 1:
        raise ExitRefused('invalid account version')
    ids = plan['ids']
    if not isinstance(ids, dict) or set(ids) != {'evaluation', 'prediction_log'}:
        raise ExitRefused('invalid plan selection')
    for values in ids.values():
        if not isinstance(values, list) or any(type(v) is not int or v < 1 for v in values) or values != sorted(set(values)):
            raise ExitRefused('invalid plan IDs')
    if plan['retained'] != ['account', 'audit', 'encrypted_archives', 'downloaded_exports']:
        raise ExitRefused('invalid retained scope')
    body = {k: v for k, v in plan.items() if k != 'sha256'}
    digest = hashlib.sha256(json.dumps(body, sort_keys=True, separators=(',', ':'), allow_nan=False).encode()).hexdigest()
    if plan['sha256'] != digest:
        raise ExitRefused('invalid plan digest')
    return actor, owner, digest


def verify_owner_data_exit(session_factory, *, expected_plan):
    """Read a consistent snapshot; never retry cleanup or infer missing audit.

    A matching durable event and exact target set prove the selected operation
    committed. Absent audit, duplicates, restored IDs and legacy unbound events
    remain a review case. This does not certify destruction of archived copies.
    """
    actor_id, owner_id, digest = _reviewed_plan(expected_plan)
    models = {'evaluation': Evaluation, 'prediction_log': PredictionLog}
    with session_factory() as session:
        dialect = session.get_bind().dialect.name
        if dialect == 'postgresql':
            session.execute(sa.text('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'))
            session.execute(sa.text("SET LOCAL statement_timeout = '60s'"))
        elif dialect == 'sqlite':
            session.execute(sa.text('BEGIN'))
        else:
            raise ExitRefused('unsupported database')
        actor = session.execute(sa.select(User.role, User.is_blocked).where(User.id == actor_id)).first()
        if actor is None or actor.role != 'admin' or actor.is_blocked:
            raise ExitRefused('active administrator required')
        remaining = {kind: session.execute(sa.select(sa.func.count()).select_from(model).where(
            model.owner_user_id == owner_id, model.data_scope == 'pilot'
        )).scalar_one() for kind, model in models.items()}
        result = {'operation': 'verify', 'status': 'unconfirmed', 'requires_review': True,
                  'read_only': True, 'retry': False, 'full_erasure': False,
                  'plan_sha256': digest, 'remaining_owner_rows': remaining}
        events = session.execute(sa.select(ProjectAccessEvent).where(
            ProjectAccessEvent.actor_user_id == actor_id,
            ProjectAccessEvent.action == 'delete',
            ProjectAccessEvent.method == 'OPERATOR',
            ProjectAccessEvent.route_template == 'maintenance/pilot-owner-data-exit',
            ProjectAccessEvent.outcome == 'ok', ProjectAccessEvent.status_code == 200,
            ProjectAccessEvent.filters['plan_sha256'].as_string() == digest,
            ProjectAccessEvent.filters['owner_user_id'].as_string() == str(owner_id),
            ProjectAccessEvent.filters['data_scope'].as_string() == 'pilot',
        )).scalars().all()
        if len(events) != 1:
            return {**result, 'reason': 'no_unique_bound_audit'}
        event = events[0]
        expected = {(kind, row_id, owner_id, 'pilot', 'deleted')
                    for kind, values in expected_plan['ids'].items() for row_id in values}
        targets = session.execute(sa.select(
            ProjectAccessTarget.resource_type, ProjectAccessTarget.resource_id,
            ProjectAccessTarget.owner_user_id, ProjectAccessTarget.data_scope, ProjectAccessTarget.effect
        ).where(ProjectAccessTarget.event_id == event.id)).all()
        if event.affected_count != len(expected) or len(targets) != len(expected) or set(targets) != expected:
            return {**result, 'reason': 'audit_targets_mismatch'}
        for kind, model in models.items():
            # Even a restored/reused id in another scope requires review;
            # never expose that other row's contents or owner.
            present = session.execute(sa.select(model.id).where(
                model.id.in_(expected_plan['ids'][kind])
            ).limit(1)).first()
            if present:
                return {**result, 'reason': 'selected_ids_present', 'committed_audit_found': True}
        return {**result, 'status': 'committed', 'requires_review': False,
                'audit_event_id': str(event.id)}
