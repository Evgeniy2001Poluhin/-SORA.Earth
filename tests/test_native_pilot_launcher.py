"""Refusals must happen before DB commands and leave an occupied listener alone."""
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[1]
LAUNCHER = ROOT / 'e2e/ownership/run-local.sh'


def run_launcher(tmp_path, overrides):
    stub = tmp_path / 'bin'
    stub.mkdir()
    marker = tmp_path / 'database-command-called'
    for name in ('initdb', 'pg_ctl', 'createdb', 'docker'):
        f = stub / name
        f.write_text('#!/bin/sh\ntouch "' + str(marker) + '"\nexit 99\n')
        f.chmod(0o700)
    env = {**os.environ, 'PATH': str(stub) + os.pathsep + os.environ['PATH'],
           'E2E_VENV': str(Path(sys.executable).parent.parent), 'E2E_PG_MODE': 'native',
           **overrides}
    result = subprocess.run(['bash', str(LAUNCHER)], env=env, capture_output=True, text=True, timeout=10)
    assert not marker.exists(), result.stdout + result.stderr
    return result


@pytest.mark.parametrize('override', [
    {'E2E_PG_MODE': 'unknown'}, {'E2E_BACKEND_PORT': '8000'}, {'E2E_BACKEND_PORT': '08000'},
    {'E2E_BACKEND_PORT': '0'}, {'E2E_BACKEND_PORT': '65536'}, {'E2E_BACKEND_PORT': '-1'},
    {'E2E_PG_PORT': '65536'}, {'E2E_SERVE_ONLY': 'yes'}, {'E2E_SKIP_BROWSER_INSTALL': 'yes'},
    {'E2E_READY_SECONDS': '0'}, {'E2E_READY_SECONDS': '601'},
])
def test_refuses_bad_configuration_before_starting_any_database(tmp_path, override):
    result = run_launcher(tmp_path, override)
    assert result.returncode == 2, result.stdout + result.stderr
    assert 'ERROR:' in result.stderr


def test_occupied_backend_does_not_start_database_or_close_listener(tmp_path):
    if not shutil.which('lsof'):
        pytest.skip('launcher requires lsof')
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        listener.listen()
        port = listener.getsockname()[1]
        if port == 8000:
            pytest.skip('reserved port assigned')
        result = run_launcher(tmp_path, {'E2E_BACKEND_PORT': str(port)})
        assert result.returncode == 2, result.stdout + result.stderr
        assert 'is in use' in result.stderr
        with socket.create_connection(('127.0.0.1', port), timeout=1):
            pass
