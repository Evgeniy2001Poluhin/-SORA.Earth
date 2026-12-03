"""Pilot identity must survive export, protocol, reception and decryption."""
from datetime import datetime, timedelta, timezone
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace
import pytest

ROOT=Path(__file__).resolve().parents[1]
PATH=Path(os.environ.get('PILOT_TRANSPORT_UNDER_TEST', ROOT/'scripts/backup_transport.py'))
spec=importlib.util.spec_from_file_location('pilot_transport',PATH)
t=importlib.util.module_from_spec(spec);spec.loader.exec_module(t)


@pytest.fixture(scope='module')
def keys(tmp_path_factory):
    root=tmp_path_factory.mktemp('pilot-fixture-keys')
    key=root/'identity.pem';pub=root/'recipient.pem'
    subprocess.run(['openssl','genpkey','-algorithm','RSA','-pkeyopt','rsa_keygen_bits:3072','-out',str(key)],check=True,capture_output=True)
    subprocess.run(['openssl','pkey','-in',str(key),'-pubout','-out',str(pub)],check=True,capture_output=True)
    return key,pub


@pytest.fixture
def exported(tmp_path,keys):
    ident=(datetime.now(timezone.utc)-timedelta(seconds=2)).strftime('%Y%m%dT%H%M%SZ')
    dump=tmp_path/('sora_pilot_'+ident+'.dump');dump.write_bytes(b'ONLY synthetic pilot fixture\x00\xff')
    Path(str(dump)+'.sha256').write_text(hashlib.sha256(dump.read_bytes()).hexdigest()+'  ignored')
    args=SimpleNamespace(dump=dump,root=tmp_path/'export',recipient=keys[1],reader_group=None,crypto_python=sys.executable,database='sora_pilot')
    assert t.export(args)['status']=='exported'
    return args,ident,keys[0]


class Peer:
    def __init__(self,root):self.root=root;self.calls=[]
    def fetch(self,request,destination,limit):
        self.calls.append(request);out=io.BytesIO();t.serve(self.root,request,out)
        assert len(out.getvalue())<=limit;destination.write(out.getvalue())


def test_pilot_encrypt_pull_decrypt_preserves_explicit_identity(exported,tmp_path):
    args,ident,key=exported
    assert t.export(args)['status']=='already_exported'
    manifest,_=t.read_manifest(args.root,ident,'sora_pilot');assert manifest['database']=='sora_pilot'
    root=tmp_path/'receiver';peer=Peer(args.root)
    assert t.pull(root,peer,'sora_pilot')['new_backups']==[ident]
    peer.calls.clear();assert t.pull(root,peer,'sora_pilot')['new_backups']==[]
    assert not any(c.startswith('part ') for c in peer.calls)
    recovery=SimpleNamespace(backup=root/'completed'/ident,identity=key,output=tmp_path/'restore',crypto_python=sys.executable,database='sora_pilot')
    assert t.restore_files(recovery)['database_restore']=='not_performed'
    assert (recovery.output/'dump').read_bytes()==args.dump.read_bytes()
    assert json.loads((recovery.output/'metadata.json').read_text())['database']=='sora_pilot'


@pytest.mark.parametrize('bad',[None,'sora_earth'])
def test_wrong_or_missing_identity_is_rejected_before_receiving_parts(exported,tmp_path,bad):
    args,ident,_=exported;p=args.root/ident/'manifest.json';doc=json.loads(p.read_text())
    if bad is None:doc.pop('database')
    else:doc['database']=bad
    p.write_text(json.dumps(doc));peer=Peer(args.root)
    with pytest.raises(ValueError,match='database_identity'):t.pull(tmp_path/'receiver',peer,'sora_pilot')
    assert not any(c.startswith('part ') for c in peer.calls)
    assert not list((tmp_path/'receiver'/'completed').iterdir())


@pytest.mark.parametrize('operation',['list','manifest {id}','part {id} payload.enc'])
def test_restricted_reader_checks_database_for_each_protocol_operation(exported,operation):
    args,ident,_=exported;operation=operation.format(id=ident)
    good=io.BytesIO();t.serve(args.root,operation,good,'sora_pilot');assert good.getvalue()
    with pytest.raises(ValueError,match='database_identity'):t.serve(args.root,operation,io.BytesIO(),'sora_earth')


@pytest.mark.parametrize('name',['../sora_pilot','sora_pilot;id','SORA_PILOT','',None,'a'*64])
def test_invalid_export_database_refused_without_publishing(tmp_path,name):
    ident=datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ');dump=tmp_path/('sora_pilot_'+ident+'.dump');dump.write_bytes(b'fixture')
    args=SimpleNamespace(dump=dump,root=tmp_path/'export',database=name)
    with pytest.raises(ValueError,match='database_name'):t.export(args)
    assert not args.root.exists()


def test_export_refuses_wrong_database_filename(tmp_path):
    dump=tmp_path/'sora_earth_20261201T000000Z.dump';dump.write_bytes(b'fixture')
    with pytest.raises(ValueError,match='unexpected_dump_name'):
        t.export(SimpleNamespace(dump=dump,root=tmp_path/'export',database='sora_pilot'))
    assert not (tmp_path/'export').exists()


def test_immutable_export_refuses_manifest_from_another_database(exported):
    args,ident,_=exported;p=args.root/ident/'manifest.json';d=json.loads(p.read_text());d['database']='sora_earth';p.write_text(json.dumps(d))
    with pytest.raises(ValueError,match='database_identity'):t.export(args)


def test_decryption_refuses_outer_and_inner_identity_mismatch(exported,tmp_path):
    args,ident,key=exported;p=args.root/ident/'manifest.json';d=json.loads(p.read_text());d['database']='other';p.write_text(json.dumps(d))
    root=tmp_path/'receiver';t.pull(root,Peer(args.root),'other')
    recovery=SimpleNamespace(backup=root/'completed'/ident,identity=key,output=tmp_path/'restore',crypto_python=sys.executable,database='other')
    with pytest.raises(ValueError,match='decrypted_database_identity_failure'):t.restore_files(recovery)
    assert not recovery.output.exists();assert not list(tmp_path.glob('.restore-*'))


def test_cli_latest_selects_only_named_database(tmp_path,keys):
    ident=(datetime.now(timezone.utc)-timedelta(seconds=2)).strftime('%Y%m%dT%H%M%SZ')
    for db in ['sora_pilot','sora_earth']:
        p=tmp_path/(db+'_'+ident+'.dump');p.write_bytes(db.encode());Path(str(p)+'.sha256').write_text(hashlib.sha256(p.read_bytes()).hexdigest())
    result=subprocess.run([sys.executable,str(PATH),'export-latest','--source',str(tmp_path),'--root',str(tmp_path/'export'),'--recipient',str(keys[1]),'--database','sora_pilot'],capture_output=True,text=True)
    assert result.returncode==0,result.stderr
    d,_=t.read_manifest(tmp_path/'export',ident,'sora_pilot')
    assert d['source_dump_sha256']==hashlib.sha256(b'sora_pilot').hexdigest()


def test_explicit_default_database_accepts_genuine_legacy_document_shape(tmp_path,keys,monkeypatch):
    ident=(datetime.now(timezone.utc)-timedelta(seconds=2)).strftime('%Y%m%dT%H%M%SZ')
    dump=tmp_path/('sora_earth_'+ident+'.dump');dump.write_bytes(b'legacy synthetic fixture')
    Path(str(dump)+'.sha256').write_text(hashlib.sha256(dump.read_bytes()).hexdigest())
    args=SimpleNamespace(dump=dump,root=tmp_path/'export',recipient=keys[1],reader_group=None,crypto_python=sys.executable,database='sora_earth')
    # The historical protocol had no database field in either JSON document.
    original_dumps=t.json.dumps
    def legacy_json(value,*a,**kw):
        if isinstance(value,dict):value={k:v for k,v in value.items() if k!='database'}
        return original_dumps(value,*a,**kw)
    with monkeypatch.context() as legacy_writer:
        legacy_writer.setattr(t.json,'dumps',legacy_json)
        t.export(args)
    assert 'database' not in json.loads((args.root/ident/'manifest.json').read_text())
    for op in ['list','manifest '+ident,'part '+ident+' payload.enc']:
        output=io.BytesIO();t.serve(args.root,op,output,'sora_earth');assert output.getvalue()
    root=tmp_path/'receiver';assert t.pull(root,Peer(args.root),'sora_earth')['new_backups']==[ident]
    assert t.status(root,'sora_earth')['freshness']=='pass'
    recovery=SimpleNamespace(backup=root/'completed'/ident,identity=keys[0],output=tmp_path/'restore',crypto_python=sys.executable,database='sora_earth')
    t.restore_files(recovery)
    assert (recovery.output/'dump').read_bytes()==dump.read_bytes()
    assert 'database' not in json.loads((recovery.output/'metadata.json').read_text())
    with pytest.raises(ValueError,match='database_identity'):t.read_manifest(args.root,ident,'sora_pilot')
