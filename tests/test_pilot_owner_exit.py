import copy
import os
import uuid
from types import SimpleNamespace
import pytest
import sqlalchemy as sa
from sqlalchemy.orm import sessionmaker
from app.database import Base, User, Evaluation, PredictionLog, ProjectAccessEvent, ProjectAccessTarget
from app.services.pilot_owner_exit import owner_data_exit, ExitRefused
from app.services.evaluation_store import save_evaluation, EvaluationOwnerUnavailable


@pytest.fixture
def stand(tmp_path):
    url = os.environ.get('PILOT_EXIT_TEST_URL')
    if url:
        assert sa.engine.make_url(url).database == 'sora_exit_synthetic'
    engine = sa.create_engine(url or ('sqlite:///' + str(tmp_path/'exit.db')))
    @sa.event.listens_for(engine, 'connect')
    def fk(connection, _):
        if engine.dialect.name == 'sqlite':
            connection.execute('PRAGMA foreign_keys=ON')
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine)
    admin, owner, other = (uuid.uuid4() for _ in range(3))
    with factory.begin() as s:
        for uid, role, blocked in [(admin,'admin',False),(owner,'specialist',True),(other,'specialist',False)]:
            s.add(User(id=uid,username=str(uid),password_hash='$argon2id$synthetic-not-for-login',role=role,is_blocked=blocked))
        s.flush()
        for model in [Evaluation, PredictionLog]:
            for i, uid, scope in [(1,owner,'pilot'),(2,owner,'pilot'),(3,other,'pilot'),(4,None,'public')]:
                s.add(model(id=i,owner_user_id=uid,data_scope=scope))
    yield factory, admin, owner, other
    Base.metadata.drop_all(engine)
    engine.dispose()


def plan(stand):
    f,a,o,_=stand
    return owner_data_exit(f,actor_id=a,owner_id=o)


def test_plan_reads_only_and_cleanup_preserves_other_scope_and_audit(stand):
    f,a,o,other=stand
    p=plan(stand)
    assert p['ids']=={'evaluation':[1,2],'prediction_log':[1,2]}
    with f() as s:
        assert s.query(ProjectAccessEvent).count()==0
        assert s.query(Evaluation).count()==4
    result=owner_data_exit(f,actor_id=a,owner_id=o,expected_plan=p)
    assert result['deleted']=={'evaluation':2,'prediction_log':2} and result['full_erasure'] is False
    with f() as s:
        for model in [Evaluation,PredictionLog]:
            assert [x.id for x in s.query(model).order_by(model.id)]==[3,4]
        assert s.query(User).count()==3
        assert s.query(ProjectAccessEvent).one().affected_count==4
        assert sorted((x.resource_type,x.resource_id,x.effect) for x in s.query(ProjectAccessTarget))==[
            ('evaluation',1,'deleted'),('evaluation',2,'deleted'),('prediction_log',1,'deleted'),('prediction_log',2,'deleted')]


@pytest.mark.parametrize('change',['active_owner','blocked_admin','non_admin','missing_owner','self'])
def test_access_refusals_do_not_delete(stand,change):
    f,a,o,other=stand
    with f.begin() as s:
        if change=='active_owner':s.get(User,o).is_blocked=False
        if change=='blocked_admin':s.get(User,a).is_blocked=True
        if change=='non_admin':s.get(User,a).role='specialist'
    if change=='missing_owner':o=uuid.uuid4()
    if change=='self':o=a
    with pytest.raises(ExitRefused):owner_data_exit(f,actor_id=a,owner_id=o)
    with f() as s:assert s.query(Evaluation).count()==4 and s.query(PredictionLog).count()==4


@pytest.mark.parametrize('change',['new_row','tampered_plan','unblocked'])
def test_changed_plan_refuses(stand,change):
    f,a,o,_=stand;p=copy.deepcopy(plan(stand))
    with f.begin() as s:
        if change=='new_row':s.add(PredictionLog(id=5,owner_user_id=o,data_scope='pilot'))
        if change=='unblocked':s.get(User,o).is_blocked=False
    if change=='tampered_plan':p['ids']['prediction_log']=[]
    with pytest.raises(ExitRefused):owner_data_exit(f,actor_id=a,owner_id=o,expected_plan=p)
    with f() as s:assert s.query(Evaluation).count()==4 and s.query(ProjectAccessEvent).count()==0


def test_audit_failure_rolls_back_both_deletions(stand):
    f,a,o,_=stand;p=plan(stand);engine=f.kw['bind']
    def fail(conn,cursor,statement,parameters,context,executemany):
        if 'INSERT INTO project_access_targets' in statement:raise RuntimeError('synthetic audit failure')
    sa.event.listen(engine,'before_cursor_execute',fail)
    try:
        with pytest.raises(RuntimeError):owner_data_exit(f,actor_id=a,owner_id=o,expected_plan=p)
    finally:sa.event.remove(engine,'before_cursor_execute',fail)
    with f() as s:
        assert s.query(Evaluation).count()==4 and s.query(PredictionLog).count()==4
        assert s.query(ProjectAccessEvent).count()==0 and s.query(ProjectAccessTarget).count()==0


def test_foreign_variant_is_not_modified(stand):
    f,a,o,other=stand
    with f.begin() as s:s.get(Evaluation,3).source_evaluation_id=1
    p=plan(stand)
    with pytest.raises(ExitRefused):owner_data_exit(f,actor_id=a,owner_id=o,expected_plan=p)
    with f() as s:assert s.get(Evaluation,3).source_evaluation_id==1 and s.query(Evaluation).count()==4


def test_save_rechecks_owner_after_earlier_authentication(stand):
    f,a,o,_=stand
    with pytest.raises(EvaluationOwnerUnavailable):
        save_evaluation(owner_user_id=o,project=SimpleNamespace(),result={},recommendation='',region_name='',lat=0,lon=0,
                        latency_ms=0,model_version='unknown',threshold=0.5,calculation_provenance={'schema_version':1},session_factory=f)
    with f() as s:assert s.query(Evaluation).count()==4 and s.query(PredictionLog).count()==4
