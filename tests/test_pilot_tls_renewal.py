"""Run the actual isolated hook; failures must never reach a reload or prod."""
import json
import os
from pathlib import Path
import subprocess
import sys
import pytest
HOOK=Path(__file__).resolve().parents[1]/'infra/pilot/tls-renew-hook.sh'


def run(tmp_path,case,lineage='/etc/letsencrypt/live/sora-earth.online'):
    bindir=tmp_path/'bin';bindir.mkdir();log=tmp_path/'calls.jsonl'
    docker=bindir/'docker'
    docker.write_text('#!'+sys.executable+'''\nimport os,sys,json
from pathlib import Path
args=sys.argv[1:]
with Path(os.environ['CALL_LOG']).open('a') as f:f.write(json.dumps(args)+'\\n')
c=os.environ['CASE']
if args[:2]==['container','ls']:
 if c=='daemon_error':sys.exit(12)
 print('' if c=='absent' else 'pilot-container-id')
elif args[0]=='inspect':
 print('other-project|true' if c=='mismatch' else 'sora-pilot-20261201|'+('false' if c=='stopped' else 'true'))
elif args[0]=='exec':
 if args[-1]=='-t' and c=='bad_config':sys.exit(5)
 if args[-1]=='reload' and c=='reload_error':sys.exit(9)
else:sys.exit(99)
''');docker.chmod(0o700)
    timeout=bindir/'timeout';timeout.write_text('#!/bin/sh\nshift\nexec "$@"\n');timeout.chmod(0o700)
    p=subprocess.run(['sh',str(HOOK)],env={**os.environ,'PATH':str(bindir)+os.pathsep+os.defpath,'CASE':case,'CALL_LOG':str(log),'RENEWED_LINEAGE':lineage,'SORA_COMPOSE_FILE':'/production/do-not-use.yml'},capture_output=True,text=True,timeout=5)
    calls=[json.loads(l) for l in log.read_text().splitlines()] if log.exists() else []
    return p,calls


@pytest.mark.parametrize('case,code,reloaded',[('ok',0,True),('absent',0,False),('stopped',0,False),('mismatch',1,False),('daemon_error',12,False),('bad_config',5,False),('reload_error',9,True)])
def test_reload_is_owned_checked_and_failure_is_not_green(tmp_path,case,code,reloaded):
    p,calls=run(tmp_path,case)
    assert p.returncode==code,p.stderr
    execs=[c for c in calls if c[0]=='exec']
    assert all(c[1]=='sora-pilot-20261201-gateway-1' for c in execs)
    assert any(c[-2:]==['-s','reload'] for c in execs) is reloaded
    if reloaded:assert execs[0][-2:]==['nginx','-t']
    assert not any(word in c for c in calls for word in ['restart','up','down','stop'])


def test_other_certificate_does_not_even_contact_docker(tmp_path):
    p,calls=run(tmp_path,'ok','/etc/letsencrypt/live/unrelated.example')
    assert p.returncode==0 and calls==[]
