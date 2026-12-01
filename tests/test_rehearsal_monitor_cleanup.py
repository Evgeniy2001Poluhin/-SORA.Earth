"""Exercise the actual monitor/lock on the host kernel, without Docker."""
import os
import signal
import subprocess
import time
from pathlib import Path

import pytest

fcntl = pytest.importorskip("fcntl", reason="requires POSIX kernel flock and bash")


REPO = Path(__file__).resolve().parents[1]


def _alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


def _wait_for(check, seconds=4):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if check():
            return True
        time.sleep(.02)
    return False


def test_monitor_cleanup_reaps_only_its_sleep_and_releases_inherited_lock(tmp_path):
    source = (REPO / "scripts/rehearse_ownership_cutover.sh").read_text()
    header = source.index("# ------------------------------------------------------------- the monitor")
    start = source.index("\n(\n", header) + 1
    end = source.index("\nMONITOR=$!", start) + len("\nMONITOR=$!")
    monitor = source[start:end]
    # Unrelated parent child: monitor cleanup must not signal it. Its lock fd
    # is explicitly closed, so it cannot hide a leaked monitor sleep's fd8.
    script = """set -u
exec 8>>"$1/lock"
python3 -I -c 'import fcntl; fcntl.flock(8, fcntl.LOCK_EX)'
sleep 120 8>&- &
guard=$!
MONITOR_INTERVAL=120
""" + monitor + """
printf '%s %s\\n' "$MONITOR" "$guard" > "$1/pids"
read -r _
wait "$MONITOR" 2>/dev/null || true
kill "$guard" 2>/dev/null
wait "$guard" 2>/dev/null || true
"""
    path = tmp_path / "monitor.sh"
    path.write_text(script)
    children = []
    monitor_pid = guard_pid = None
    with (tmp_path / "output").open("w") as output:
        parent = subprocess.Popen(["/bin/bash", str(path), str(tmp_path)], stdin=subprocess.PIPE,
                                  stdout=output, stderr=subprocess.STDOUT, text=True)
        try:
            assert _wait_for(lambda: (tmp_path / "pids").exists()), "monitor did not start"
            monitor_pid, guard_pid = map(int, (tmp_path / "pids").read_text().split())
            def find_sleep():
                result = subprocess.run(["pgrep", "-P", str(monitor_pid)], capture_output=True, text=True)
                children[:] = [int(value) for value in result.stdout.split()]
                return bool(children)
            assert _wait_for(find_sleep), "monitor never started its background sleep"
            with (tmp_path / "lock").open("a") as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    pass
                else:
                    raise AssertionError("positive control: parent did not hold the deployment lock")
            os.kill(monitor_pid, signal.SIGTERM)
            assert _wait_for(lambda: not _alive(monitor_pid)), "monitor did not terminate"
            assert _alive(guard_pid), "monitor signalled an unrelated parent child"
            with (tmp_path / "lock").open("a") as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    pass
                else:
                    raise AssertionError("monitor released the parent's lock before cleanup finished")
            parent.stdin.write("\n")
            parent.stdin.flush()
            assert parent.wait(timeout=4) == 0
            with (tmp_path / "lock").open("a") as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError as exc:
                    raise AssertionError("inherited deploy lock remains held after cleanup") from exc
                fcntl.flock(lock, fcntl.LOCK_UN)
            assert all(not _alive(pid) for pid in children), "orphan monitor sleep survives cleanup"
        finally:
            # Only PIDs created and recorded by this test; no daemon/prune.
            for pid in [*children, monitor_pid, guard_pid]:
                if pid and _alive(pid):
                    try:
                        os.kill(pid, signal.SIGTERM)
                    except ProcessLookupError:
                        pass
            if parent.poll() is None:
                parent.kill()
            parent.wait(timeout=4)
            parent.stdin.close()
