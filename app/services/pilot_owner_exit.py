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
                filters={'owner_user_id': str(owner_id), 'data_scope': 'pilot'},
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
