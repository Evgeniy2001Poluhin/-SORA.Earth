import json
import os
import uuid
from types import SimpleNamespace
import pytest
import sqlalchemy as sa
from app import pilot_owner_exit as cli
from app.services.pilot_owner_exit import ExitRefused


def envelope():
    return {'target': {'host':'pilot-pg','port':5432,'database':'sora_pilot'},
            'plan': {'owner_id':str(uuid.uuid4()), 'actor_id':str(uuid.uuid4())}}


def test_private_file_is_new_and_round_trips(tmp_path):
    path=tmp_path/'plan.json';value=envelope();cli.write_plan(path,value)
    assert path.stat().st_mode & 0o777 == 0o600 and cli.read_plan(path)==value
    with pytest.raises(FileExistsError):cli.write_plan(path,value)


@pytest.mark.parametrize('bad',['symlink','readable','duplicate','nan','fifo'])
def test_unsafe_plan_files_refuse(tmp_path,bad):
    path=tmp_path/'plan';cli.write_plan(path,envelope())
    if bad=='symlink':
        link=tmp_path/'link';link.symlink_to(path);path=link
    if bad=='readable':path.chmod(0o644)
    if bad=='duplicate':path.write_text('{"plan":{},"plan":{}}')
    if bad=='nan':path.write_text('{"plan":NaN}')
    if bad=='fifo':path.unlink();os.mkfifo(path,0o600)
    with pytest.raises((ExitRefused,OSError)):cli.read_plan(path)


@pytest.mark.parametrize('bad',['sha','owner','type','target','production','missing_url','override_host'])
def test_guards_refuse_before_connecting(tmp_path,monkeypatch,bad):
    value=envelope();path=tmp_path/'plan';owner=value['plan']['owner_id']
    if bad=='type':value['plan']=[]
    cli.write_plan(path,value);digest=cli.confirmation(value)
    monkeypatch.setenv('EXIT_TEST_URL','postgresql+psycopg://user:DO-NOT-PRINT@pilot-pg/sora_pilot')
    if bad=='production':monkeypatch.setenv('EXIT_TEST_URL','postgresql+psycopg://user:DO-NOT-PRINT@pilot-pg/sora_earth')
    if bad=='missing_url':monkeypatch.delenv('EXIT_TEST_URL')
    if bad=='target':monkeypatch.setenv('EXIT_TEST_URL','postgresql+psycopg://user:DO-NOT-PRINT@another-host/sora_pilot')
    if bad=='override_host':monkeypatch.setenv('EXIT_TEST_URL','postgresql+psycopg://user:DO-NOT-PRINT@pilot-pg/sora_pilot?host=another-host')
    monkeypatch.setattr(cli.sa,'create_engine',lambda *a,**kw:pytest.fail('guard connected to database'))
    args=cli.parser().parse_args(['--database-env','EXIT_TEST_URL','--expected-database','sora_pilot','apply','--plan',str(path),'--confirm-sha','0'*64 if bad=='sha' else digest,'--confirm-owner',str(uuid.uuid4()) if bad=='owner' else owner])
    with pytest.raises((ExitRefused,ValueError)):cli.execute(args)


def test_database_error_does_not_claim_rollback_or_echo_credentials(tmp_path,monkeypatch,capsys):
    value=envelope();path=tmp_path/'plan';cli.write_plan(path,value)
    def uncertain(_):raise sa.exc.OperationalError('sql',{},RuntimeError('DO-NOT-PRINT'))
    monkeypatch.setattr(cli,'execute',uncertain)
    rc=cli.main(['--database-env','EXIT_TEST_URL','--expected-database','sora_pilot','apply','--plan',str(path),'--confirm-sha',cli.confirmation(value),'--confirm-owner',value['plan']['owner_id']])
    out=capsys.readouterr();assert rc==3 and 'DO-NOT-PRINT' not in out.err
    assert json.loads(out.err)['applied']=='unknown' and json.loads(out.err)['requires_review']


def test_verify_errors_do_not_claim_no_deletion(tmp_path,monkeypatch,capsys):
    def refused(_):raise ExitRefused('synthetic unsafe plan')
    monkeypatch.setattr(cli,'execute',refused)
    rc=cli.main(['--database-env','EXIT_TEST_URL','--expected-database','sora_pilot','verify','--plan',str(tmp_path/'missing'),'--confirm-sha','0'*64,'--confirm-owner',str(uuid.uuid4())])
    assert rc==2 and json.loads(capsys.readouterr().err)['applied']=='unknown'
