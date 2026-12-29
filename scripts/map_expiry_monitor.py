"""One local macOS map freshness check. Run with /usr/bin/python3 -I -B."""
import argparse
import datetime as dt
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import map_expiry_check as expiry  # noqa: E402

ROOT = Path.home() / ".local/share/sora-map-alerts"
APP = Path.home() / "Applications/SORAMapAlerts.app/Contents/MacOS/SoraMapAlerts"
URL = "https://sora-earth.online/api/v1/map/countries"
STEPS = (1, 3, 7, 14, 30, 60)
MAX_BYTES = 1_000_000


def unique_object(items):
    result = dict(items)
    if len(result) != len(items):
        raise ValueError("ambiguous response")
    return result


def fetch():
    # Ignore curlrc, credentials and redirects. A login page cannot count as success.
    result = subprocess.run(
        ["/usr/bin/curl", "-q", "--proto", "=https", "--silent", "--fail",
         "--connect-timeout", "6", "--max-time", "20", "--max-filesize", str(MAX_BYTES),
         "--write-out", "\n%{http_code} %{content_type}", URL],
        check=True, stdout=subprocess.PIPE, timeout=25,
    )
    body, _, footer = result.stdout.rpartition(b"\n")
    if len(body) > MAX_BYTES or footer.lower().split(b";", 1)[0].strip() != b"200 application/json":
        raise ValueError("unexpected HTTP response")
    return json.loads(body.decode("utf-8"), object_pairs_hook=unique_object)


def classify(report):
    """Deduplicate by impact and deadline milestone, independent of check time."""
    if not report.get("table_sha256"):
        raise ValueError("unavailable source table")
    if report["expired"]:
        return ["expired", report["expired_inputs"], report["expired"], report["scored"]]
    days = report["days"]
    if days is not None and 0 < days <= STEPS[-1]:
        step = next(n for n in STEPS if days <= n)
        return ["due", report["deadline"], step, report["affected"], report["losing_score"]]
    # The reviewed table has one incomplete row (NZL, missing Gini).
    if report["scored"] < report["total"] - 1:
        return ["coverage", report["scored"]]
    return []


def notify(event, data):
    numbers = [data.get(k) or 0 for k in ("days", "affected", "losing_score", "expired", "scored")]
    if event != "due":
        numbers[0] = 0
    args = [str(APP), event] + [str(v) for v in numbers] + ["33"]
    result = subprocess.run(args, stdout=subprocess.PIPE, timeout=12, check=False)
    return result.returncode == 0 and json.loads(result.stdout).get("request_accepted") is True


def step(previous, now, read=fetch, send=notify):
    state = {"checked_utc": now.isoformat(), "accepted": previous.get("accepted", []),
             "consecutive_failures": 0}
    try:
        report = expiry.check(read(), now.date())
        event = classify(report)
        state["report"] = report
    except (ValueError, TypeError, KeyError, OSError, subprocess.SubprocessError, RecursionError, OverflowError):
        report = {}
        state["consecutive_failures"] = previous.get("consecutive_failures", 0) + 1
        state["status"] = "check_failed"
        if state["consecutive_failures"] < 2:
            return state
        event = ["failure"]

    state["status"] = event[0] if event else "ok"
    if event == state["accepted"]:
        return state
    # Return to normal only after an alert was actually accepted.
    action = event[0] if event else "recovery"
    try:
        sent = send(action, report)
    except (ValueError, OSError, subprocess.SubprocessError):
        sent = False
    state["notification"] = {"event": action, "accepted_by_mac": sent}
    if sent:
        state["accepted"] = event
    return state


def run(root=ROOT):
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = root / "status.json"
    with (root / "monitor.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            previous = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(previous, dict) or type(previous.get("consecutive_failures")) is not int:
                previous = {}
        except (FileNotFoundError, ValueError):
            previous = {}
        state = step(previous, dt.datetime.now(dt.timezone.utc))
        with tempfile.NamedTemporaryFile(mode="w", dir=root, delete=False) as tmp:
            json.dump(state, tmp, sort_keys=True)
            tmp.flush()
            os.fsync(tmp.fileno())
        os.replace(tmp.name, path)
        return state


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group(required=True)
    modes.add_argument("--probe", action="store_true", help="read the public map only")
    modes.add_argument("--run", action="store_true", help="update status and alert on change")
    args = parser.parse_args()
    if args.probe:
        report = expiry.check(fetch(), dt.datetime.now(dt.timezone.utc).date())
        print(json.dumps({"report": report, "event": classify(report)}))
        return 0
    state = run()
    print(json.dumps(state))
    if state.get("notification", {}).get("accepted_by_mac") is False:
        return 2
    return int(bool(state["consecutive_failures"]))


if __name__ == "__main__":
    sys.exit(main())
