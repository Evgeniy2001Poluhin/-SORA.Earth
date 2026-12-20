"""Refusals must happen before DB commands and leave an occupied listener alone."""
import os
from pathlib import Path
import shlex
import shutil
import socket
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[1]
LAUNCHER = ROOT / 'e2e/ownership/run-local.sh'


def run_launcher(tmp_path, overrides, *, without_lsof=False):
    stub = tmp_path / 'bin'
    stub.mkdir()
    marker = tmp_path / 'database-command-called'
    # The real --begin would overwrite a developer's last browser report.
    # Record the launcher's flag without running a browser or touching that file.
    node = stub / "node"
    node.write_text('#!/bin/sh\n[ "$3" = "--begin" ] || exit 98\necho "$E2E_CLOSED_PILOT" > "$PROBE"\n')
    node.chmod(0o700)
    temp = stub / "mktemp"
    temp.write_text('#!/bin/sh\nmkdir "$HOME/logs" && echo "$HOME/logs"\n')
    temp.chmod(0o700)
    for name in ('initdb', 'pg_ctl', 'createdb', 'psql', 'docker'):
        f = stub / name
        f.write_text('#!/bin/sh\ntouch "' + str(marker) + '"\nexit 99\n')
        f.chmod(0o700)
    path = str(stub) + os.pathsep + os.environ["PATH"]
    if without_lsof:
        for tool in ("dirname", "mkdir", "id", "env", "touch"):
            (stub / tool).symlink_to(shutil.which(tool))
        path = str(stub)
    env = {'PATH': path, 'HOME': str(tmp_path), 'PROBE': str(tmp_path / "begin-mode"),
           'E2E_VENV': str(Path(sys.executable).parent.parent), 'E2E_PG_MODE': 'native',
           **overrides}
    result = subprocess.run([shutil.which('bash'), str(LAUNCHER)], env=env, capture_output=True, text=True, timeout=10)
    assert not marker.exists(), result.stdout + result.stderr
    return result


@pytest.mark.parametrize('override', [
    {'E2E_PG_MODE': 'unknown'}, {'E2E_BACKEND_PORT': '8000'}, {'E2E_BACKEND_PORT': '08000'},
    {'E2E_BACKEND_PORT': '0'}, {'E2E_BACKEND_PORT': '65536'}, {'E2E_BACKEND_PORT': '-1'},
    {'E2E_PG_PORT': '65536'}, {'E2E_SERVE_ONLY': 'yes'}, {'E2E_SKIP_BROWSER_INSTALL': 'yes'},
    {'E2E_CLOSED_PILOT': ''}, {'E2E_CLOSED_PILOT': 'true'},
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


def test_missing_listener_check_refuses_before_database_commands(tmp_path):
    result = run_launcher(tmp_path, {}, without_lsof=True)
    assert result.returncode == 2
    assert "lsof" in result.stderr


def test_rehearsal_recipe_requests_closed_pilot_before_setup(tmp_path):
    text = (ROOT / "docs/pilot/LOCAL_PILOT_REHEARSAL.md").read_text()
    recipe = text.split("```sh", 1)[1].split("```", 1)[0].replace("\\\n", " ")
    args = shlex.split(recipe)
    assert args[-2:] == ["bash", "e2e/ownership/run-local.sh"]
    flags = dict(arg.split("=", 1) for arg in args[:-2])
    assert all(key.startswith("E2E_") for key in flags)
    assert flags["E2E_PG_MODE"] == "native"
    # Stop at the missing venv. Never execute commands from documentation.
    flags["E2E_VENV"] = str(tmp_path / "absent")
    result = run_launcher(tmp_path, flags)
    assert result.returncode == 1 and "no Python" in result.stdout
    assert (tmp_path / "begin-mode").read_text().strip() == "1"
