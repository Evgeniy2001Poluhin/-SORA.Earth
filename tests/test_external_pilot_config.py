"""Isolation properties must survive compose edits before any VPS operation."""
import importlib.util
from pathlib import Path
import pytest
import yaml
ROOT = Path(__file__).resolve().parents[1]
CONFIG = yaml.safe_load((ROOT/'infra/pilot/compose.yml').read_text())
spec = importlib.util.spec_from_file_location('pilot_provision', ROOT/'infra/pilot/provision.py')
provision = importlib.util.module_from_spec(spec)
spec.loader.exec_module(provision)


def test_isolated_project_and_only_gateway_has_public_port():
    assert CONFIG['name'] == 'sora-pilot-20261201'
    assert CONFIG['networks']['pilot']['internal'] is True
    assert CONFIG['services']['gateway']['ports'] == ['8443:443']
    for name, service in CONFIG['services'].items():
        assert 'container_name' not in service and 'env_file' not in service
        assert service['mem_limit'] and service['cpus']
        assert not service.get('privileged', False)
        if name != 'gateway':
            assert not service.get('ports')
            assert service['networks'] == ['pilot']
    assert not any(v.get('external') or v.get('name') for v in CONFIG['volumes'].values())


def test_no_scheduler_startup_hooks_or_production_data_mounts():
    assert 'scheduler' not in CONFIG['services']
    backend = CONFIG['services']['backend']
    assert backend['environment']['RUN_SCHEDULER'] == 'false'
    assert backend['environment']['SORA_ENV'] == 'production'
    assert backend['environment']['SORA_OFFLINE'] == '1'
    assert backend['command'][backend['command'].index('--lifespan')+1] == 'off'
    for name,s in CONFIG['services'].items():
        for mount in s.get('volumes',[]):
            assert '/opt/sora_earth_ai_platform' not in mount
            if mount.startswith('/'):assert name == 'gateway' and mount == '/etc/letsencrypt:/etc/letsencrypt:ro'


@pytest.mark.parametrize('url', ['', 'sqlite:///:memory:',
    'postgresql+psycopg://pilot:x@postgres:5432/sora_pilot',
    'postgresql+psycopg://pilot:x@pilot-pg:5432/sora_earth',
    'postgresql+psycopg://root:x@pilot-pg:5432/sora_pilot',
    'postgresql+psycopg://pilot:x@pilot-pg:5433/sora_pilot'])
def test_provision_refuses_wrong_targets_before_database_import(url):
    with pytest.raises(ValueError):provision.check_target(url)


def test_provision_accepts_exact_isolated_target():
    provision.check_target('postgresql+psycopg://pilot:not-a-real-secret@pilot-pg:5432/sora_pilot')


def test_image_context_excludes_runtime_secrets_and_model_mount():
    rules = (ROOT/'infra/pilot/build.dockerignore').read_text().splitlines()
    assert 'private/' in rules and 'models/' in rules


def test_tmpfs_options_are_one_mount_not_two_yaml_items():
    assert CONFIG['services']['backend']['tmpfs'] == ['/tmp:mode=1777,size=64m']


def test_redis_is_valid_isolated_and_backend_restart_is_bounded():
    backend = CONFIG['services']['backend']
    assert backend['environment']['REDIS_URL'] == 'redis://pilot-redis:6379/0'
    assert backend['restart'] == 'on-failure:3'
    redis = CONFIG['services']['pilot-redis']
    assert redis['networks'] == ['pilot'] and not redis.get('ports')
    assert redis['command'] == ['redis-server', '--save', '', '--appendonly', 'no']
