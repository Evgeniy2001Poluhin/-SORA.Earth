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


@pytest.mark.parametrize("condition", ["foreign", "late", "truncated"])
def test_backend_probes_require_the_launchers_listener(tmp_path, condition):
    # Exercise the actual readiness block without starting a DB, backend or HTTP client.
    script = LAUNCHER.read_text()
    block = script[script.index('BASE="http://127.0.0.1:'):script.index('echo "Backend ready')]
    (tmp_path / "grep").symlink_to(shutil.which("grep"))
    harness = r"""
set -euo pipefail
BACKEND_PORT=18765
UVICORN_PID=101
READY_SECONDS=8
kill() { [ "$1" = "-0" ]; }
sleep() { :; }
lsof() {
  if [ "$CASE" = foreign ]; then echo 202; return; fi
  if [ "$CASE" = late ] && [ ! -f listening ]; then : > listening; return 1; fi
  : > owned
  echo 101
}
curl() {
  echo "$*" >> calls
  [ -f owned ] || : > premature
  echo '<div id="root"></div>'
  if [ "$CASE" = truncated ] && [[ "$*" == */history ]]; then return 28; fi
  return 0
}
"""
    result = subprocess.run(
        [shutil.which("bash"), "-c", harness + block], cwd=tmp_path,
        env={"PATH": str(tmp_path), "CASE": condition}, capture_output=True, text=True, timeout=5,
    )
    calls = tmp_path / "calls"
    if condition == "foreign":
        assert result.returncode == 1 and not calls.exists()
        assert "listener" in result.stderr
        return
    if condition == "truncated":
        assert result.returncode == 1 and "/history" in result.stderr
        return
    assert result.returncode == 0, result.stderr
    assert not (tmp_path / "premature").exists()
    requests = calls.read_text().splitlines()
    assert len(requests) == 5
    for request in requests:
        args = request.split()
        assert args[0] == "-q" and args[args.index("--noproxy") + 1] == "*"
        assert 0 < float(args[args.index("--max-time") + 1]) <= 5


@pytest.mark.parametrize("mode,workers", [("native", "2"), ("docker", "unset")])
def test_spa_build_bounds_native_workers_without_changing_the_pilot_flags(tmp_path, mode, workers):
    script = LAUNCHER.read_text()
    block = script[script.index('echo "=== Production SPA build'):script.index("if grep -rqF --include=")]
    web = tmp_path / "web"
    (web / "node_modules").mkdir(parents=True)
    npm = tmp_path / "npm"
    npm.write_text("""#!/bin/sh
echo "$* $VITE_API_BASE $VITE_CLOSED_PILOT ${RAYON_NUM_THREADS-unset} ${TOKIO_WORKER_THREADS-unset}"
""")
    npm.chmod(0o700)
    harness = """
set -eu
PROJECT_ROOT="$PWD"
LOG_DIR="$PWD"
CLOSED_PILOT=1
SAFE_ENV=(env -i "PATH=$PWD")
"""
    subprocess.run(
        [shutil.which("bash"), "-c", harness + block], cwd=tmp_path, check=True, timeout=5,
        env={"PATH": os.defpath, "PG_MODE": mode, "RAYON_NUM_THREADS": "99", "TOKIO_WORKER_THREADS": "99"},
    )
    assert (tmp_path / "spa-build.log").read_text().strip() == f"run build /api/v1 1 {workers} {workers}"
