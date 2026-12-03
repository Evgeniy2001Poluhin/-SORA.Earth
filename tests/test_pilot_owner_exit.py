import copy
import json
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


def test_boolean_ids_do_not_equal_the_reviewed_integer_plan(stand):
    f,a,o,_=stand;p=copy.deepcopy(plan(stand));p['ids']['evaluation'][0]=True
    with pytest.raises(ExitRefused):owner_data_exit(f,actor_id=a,owner_id=o,expected_plan=p)


def test_pg_inflight_variant_finishes_before_block_and_cleanup(stand):
    import threading
    from concurrent.futures import ThreadPoolExecutor
    f,a,o,_=stand;engine=f.kw['bind']
    if engine.dialect.name!='postgresql':pytest.skip('requires real PostgreSQL locking')
    with f.begin() as s:
        s.get(User,o).is_blocked=False
        for table in ['evaluations','predictions_log']:
            s.execute(sa.text("SELECT setval(pg_get_serial_sequence(:table,'id'),4)"),{'table':table})
    entered=threading.Event();release=threading.Event();block_started=threading.Event()
    def pause(conn,cursor,statement,parameters,context,executemany):
        if statement.startswith('INSERT INTO evaluations'):
            entered.set()
            assert release.wait(8), 'test did not release in-flight save'
    sa.event.listen(engine,'before_cursor_execute',pause)
    def save():
        project=SimpleNamespace(name='synthetic variant',budget=100000,co2_reduction=50,social_impact=7,duration_months=12,category='Solar Energy',region='Germany')
        result={'total_score':60,'environment_score':60,'social_score':60,'economic_score':60,'success_probability':70,'risk_level':'Medium'}
        return save_evaluation(owner_user_id=o,project=project,result=result,recommendation='',region_name='Europe',lat=0,lon=0,latency_ms=1,model_version='unknown',threshold=.5,calculation_provenance={'schema_version':1},source_evaluation_id=1,session_factory=f)
    def block():
        with f.begin() as s:
            block_started.set()
            s.execute(sa.update(User).where(User.id==o).values(is_blocked=True))
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            writer=pool.submit(save)
            try:
                assert entered.wait(8)
                blocker=pool.submit(block);assert block_started.wait(3)
                from concurrent.futures import TimeoutError
                with pytest.raises(TimeoutError):blocker.result(timeout=.25)
            finally:release.set()
            saved_id=writer.result(timeout=8);blocker.result(timeout=8)
        fresh=plan(stand);assert saved_id in fresh['ids']['evaluation']
        result=owner_data_exit(f,actor_id=a,owner_id=o,expected_plan=fresh)
        assert result['deleted']=={'evaluation':3,'prediction_log':3}
        with pytest.raises(EvaluationOwnerUnavailable):save()
    finally:
        release.set();sa.event.remove(engine,'before_cursor_execute',pause)


def test_pg_cleanup_holds_writers_and_second_cleanup_refuses_stale_plan(stand):
    import threading
    from concurrent.futures import ThreadPoolExecutor, TimeoutError
    f,a,o,other=stand;engine=f.kw['bind']
    if engine.dialect.name!='postgresql':pytest.skip('requires real PostgreSQL locking')
    p=plan(stand);entered=threading.Event();release=threading.Event();started=threading.Event()
    def pause(conn,cursor,statement,parameters,context,executemany):
        if statement.startswith('DELETE FROM predictions_log') and not entered.is_set():
            entered.set();assert release.wait(8)
    sa.event.listen(engine,'before_cursor_execute',pause)
    def other_write():
        with f.begin() as s:
            started.set();s.execute(sa.insert(PredictionLog).values(id=99,owner_user_id=other,data_scope='pilot'))
    try:
        with ThreadPoolExecutor(max_workers=3) as pool:
            first=pool.submit(owner_data_exit,f,actor_id=a,owner_id=o,expected_plan=p)
            try:
                assert entered.wait(8)
                writer=pool.submit(other_write);assert started.wait(3)
                second=pool.submit(owner_data_exit,f,actor_id=a,owner_id=o,expected_plan=p)
                with pytest.raises(TimeoutError):writer.result(timeout=.25)
            finally:release.set()
            assert first.result(timeout=8)['applied']
            writer.result(timeout=8)
            with pytest.raises(ExitRefused):second.result(timeout=8)
        with f() as s:assert s.get(PredictionLog,99).owner_user_id==other and s.query(ProjectAccessEvent).count()==1
    finally:
        release.set();sa.event.remove(engine,'before_cursor_execute',pause)


def test_pg_cli_plan_and_apply_use_the_same_reviewed_target(stand,tmp_path,monkeypatch,capsys):
    from app import pilot_owner_exit as cli
    f,a,o,_=stand
    if f.kw['bind'].dialect.name!='postgresql':pytest.skip('PostgreSQL operator entrypoint')
    monkeypatch.setenv('EXIT_TEST_URL',os.environ['PILOT_EXIT_TEST_URL']);path=tmp_path/'reviewed.json'
    common=['--database-env','EXIT_TEST_URL','--expected-database','sora_exit_synthetic']
    assert cli.main(common+['plan','--actor',str(a),'--owner',str(o),'--out',str(path)])==0
    preview=json.loads(capsys.readouterr().out)
    with f() as s:assert s.query(Evaluation).count()==4
    assert cli.main(common+['apply','--plan',str(path),'--confirm-sha',preview['confirmation_sha256'],'--confirm-owner',str(o)])==0
    result=json.loads(capsys.readouterr().out);assert result['deleted']=={'evaluation':2,'prediction_log':2}
