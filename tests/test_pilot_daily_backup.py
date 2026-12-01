"""Exercise actual shell routing through command doubles; no Docker or DB used."""
import json
import os
from pathlib import Path
import subprocess
import pytest

ROOT = Path(__file__).resolve().parents[1]
DAILY = ROOT / "scripts/backup_local_daily.sh"
WRAPPER = ROOT / "infra/pilot/backup-local.sh"


def executable(path, body):
    path.write_text("#!/usr/bin/env python3\n" + body)
    path.chmod(0o755)


def setup_commands(tmp_path):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    executable(bin_dir / "flock", "raise SystemExit(0)\n")
    executable(bin_dir / "logger", "raise SystemExit(0)\n")
    executable(bin_dir / "sha256sum", "import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],'rb').read()).hexdigest(),sys.argv[1])\n")
    executable(bin_dir / "docker", r'''import json,os,pathlib,sys
args=sys.argv[1:]
with open(os.environ['CALLS'],'a') as f:f.write(json.dumps(args)+'\n')
if args[0]=='inspect':
 print(os.environ.get('IDENTITY','sora-pilot-20261201|pilot-pg|true'))
 raise SystemExit(int(os.environ.get('INSPECT_EXIT','0')))
i=args.index('exec'); service=args[i+2]; command=args[i+3:]
if service!=os.environ['EXPECTED_SERVICE']:raise SystemExit(61)
c=command[0]
if c=='pg_isready':raise SystemExit(0)
if c=='pg_dump':
 pathlib.Path(command[command.index('--file')+1]).write_bytes(b'synthetic-dump')
elif c=='pg_restore':raise SystemExit(int(os.environ.get('LIST_EXIT','0')))
elif c=='cat':sys.stdout.buffer.write(pathlib.Path(command[1]).read_bytes())
elif c=='stat':print(pathlib.Path(command[3]).stat().st_size)
elif c=='rm':pathlib.Path(command[2]).unlink(missing_ok=True)
else:raise SystemExit(62)
''')
    env = os.environ.copy()
    for key in ('COMPOSE_PROJECT', 'COMPOSE_ENV_FILE', 'DB_SERVICE'):
        env.pop(key, None)
    env.update(PATH=str(bin_dir)+os.pathsep+env['PATH'], CALLS=str(tmp_path/'calls.jsonl'),
               EXPECTED_SERVICE='postgres', PROJECT_DIR=str(tmp_path),
               COMPOSE_FILE=str(tmp_path/'compose.yml'), BACKUP_DIR=str(tmp_path/'backups'),
               LOCK_FILE=str(tmp_path/'lock'), DB_NAME='testdb', DB_USER='testuser', READY_TIMEOUT='1')
    return env, bin_dir


def calls(env):
    return [json.loads(x) for x in Path(env['CALLS']).read_text().splitlines()]


def test_legacy_defaults_keep_the_existing_docker_target(tmp_path):
    env, _ = setup_commands(tmp_path)
    result = subprocess.run(['/bin/bash', str(DAILY)], env=env, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    assert all(c[:5] == ['compose','-f',env['COMPOSE_FILE'],'exec','-T'] for c in calls(env))
    assert len(list((tmp_path/'backups').glob('*.dump'))) == 1


@pytest.mark.parametrize('bad_archive', [False, True])
def test_explicit_project_envfile_and_service_are_preserved_as_arguments(tmp_path, bad_archive):
    env, _ = setup_commands(tmp_path)
    env.update(COMPOSE_PROJECT='sora-pilot-20261201', COMPOSE_ENV_FILE=str(tmp_path/'private env'),
               DB_SERVICE='pilot-pg', EXPECTED_SERVICE='pilot-pg', DB_NAME='sora_pilot')
    if bad_archive: env['LIST_EXIT']='1'
    result = subprocess.run(['/bin/bash', str(DAILY)], env=env, capture_output=True, text=True)
    assert result.returncode == (1 if bad_archive else 0), result.stderr
    prefix=['compose','-p',env['COMPOSE_PROJECT'],'--env-file',env['COMPOSE_ENV_FILE'],
            '-f',env['COMPOSE_FILE'],'exec','-T','pilot-pg']
    assert calls(env) and all(c[:len(prefix)] == prefix for c in calls(env))
    assert len(list((tmp_path/'backups').glob('*.dump'))) == (0 if bad_archive else 1)
    assert not list((tmp_path/'backups').glob('*.tmp'))


@pytest.mark.parametrize('identity,exit_code,accepted', [
 ('sora-pilot-20261201|pilot-pg|true','0',True),
 ('production|pilot-pg|true','0',False),
 ('sora-pilot-20261201|postgres|true','0',False),
 ('sora-pilot-20261201|pilot-pg|false','0',False),
 ('','1',False),
])
def test_pilot_wrapper_refuses_wrong_or_stopped_container_before_dump(tmp_path,identity,exit_code,accepted):
    env, bin_dir = setup_commands(tmp_path)
    env.update(IDENTITY=identity, INSPECT_EXIT=exit_code, DB_NAME='production',
               DB_SERVICE='postgres', COMPOSE_PROJECT='production')
    executable(bin_dir/'bash', "import json,os,pathlib,sys; pathlib.Path(os.environ['CALLS']+'.forwarded').write_text(json.dumps({'argv':sys.argv[1:],'env':{k:os.environ[k] for k in ['PROJECT_DIR','COMPOSE_PROJECT','COMPOSE_ENV_FILE','DB_NAME','DB_USER','DB_SERVICE','BACKUP_DIR','LOCK_FILE','KEEP_DAYS']}}))\n")
    result=subprocess.run(['/bin/bash',str(WRAPPER)],env=env,capture_output=True,text=True)
    forwarded=Path(env['CALLS']+'.forwarded')
    assert (result.returncode == 0) is accepted
    assert forwarded.exists() is accepted
    assert len(calls(env)) == 1
    if accepted:
        d=json.loads(forwarded.read_text()); e=d['env']
        assert d['argv']==['/opt/sora-pilot-20261201/scripts/backup_local_daily.sh']
        assert (e['COMPOSE_PROJECT'],e['DB_SERVICE'],e['DB_NAME'],e['DB_USER'])==('sora-pilot-20261201','pilot-pg','sora_pilot','pilot')
        assert e['COMPOSE_ENV_FILE']=='/opt/sora-pilot-20261201/private/runtime.env'
        assert e['BACKUP_DIR']=='/opt/sora-pilot-20261201/private/daily-backups'
        assert e['LOCK_FILE']=='/run/sora-pilot-backup/daily.lock'
        assert e['KEEP_DAYS']=='7'
