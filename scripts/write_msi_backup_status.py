"""Write one atomic JSON snapshot of the existing local encrypted-backup check.

Checks locally by default. Optional Mac pull records both transfer and local verification.
Never decrypts/restores or includes subprocess stderr/raw output.
A cached snapshot proves only its recorded time and scope, not future freshness.
"""
import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import os

FIELDS = ("latest_backup", "verified_completed_count", "completed_directory_count",
          "backup_age_seconds", "freshness", "decryption", "scope")


def report_for(returncode, stdout, checked_at):
    report = {"report_version": 1, "checked_at_utc": checked_at,
              "status": "fail", "transport_exit_code": returncode,
              "error_code": None, "backup": None}
    try:
        value = json.loads(stdout)
        if not isinstance(value, dict) or not all(k in value for k in FIELDS):
            raise ValueError("missing_fields")
        if not isinstance(value["latest_backup"], str) or not re.fullmatch(r"\d{8}T\d{6}Z", value["latest_backup"]):
            raise ValueError("bad_identity")
        # Reject impossible calendar dates as well as a malformed identifier.
        datetime.strptime(value["latest_backup"], "%Y%m%dT%H%M%SZ")
        for key in ("verified_completed_count", "completed_directory_count"):
            if type(value[key]) is not int or value[key] < 1:
                raise ValueError("bad_count")
        age = value["backup_age_seconds"]
        if type(age) not in (int, float) or not (-300 <= age <= 10**12):
            raise ValueError("bad_age")
        if value["verified_completed_count"] > value["completed_directory_count"]:
            raise ValueError("bad_count")
        expected = "pass" if age <= 26 * 3600 else "fail"
        if value["freshness"] != expected:
            raise ValueError("inconsistent_freshness")
        if value["decryption"] != "not_checked" or value["scope"] != "latest encrypted backup only":
            raise ValueError("unexpected_scope")
        report["backup"] = {key: value[key] for key in FIELDS}
        if returncode != 0:
            report["error_code"] = "transport_failed"
        elif expected != "pass":
            report["error_code"] = "backup_stale"
        else:
            report["status"] = "pass"
    except (ValueError, TypeError, OverflowError):
        report["error_code"] = "invalid_status_output"
    return report


def atomic_write(output, report):
    output = Path(output)
    if output.is_symlink():
        raise ValueError("symlink_output_refused")
    # The existing private directory must already exist; do not create paths.
    temp = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=output.parent,
                                         prefix=".status-", delete=False) as handle:
            temp = Path(handle.name)
            json.dump(report, handle, ensure_ascii=False, allow_nan=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, output)
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)


def pull_with_timeout(command):
    """Mac-only opt-in: terminate the transfer process group on timeout."""
    import signal
    process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               text=True, start_new_session=True)
    try:
        stdout, _ = process.communicate(timeout=1200)
        return subprocess.CompletedProcess(command, process.returncode, stdout=stdout)
    except BaseException:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.communicate()
        raise


def include_pull(report, result, database):
    """A healthy cached archive cannot overrule a failed transfer."""
    report.update(report_version=2, database=database,
                  pull_exit_code=None if result is None else result.returncode)
    error = None
    if result is None:
        error = "pull_process_failed"
    elif result.returncode != 0:
        error = "pull_failed"
    else:
        try:
            value = json.loads(result.stdout)
            if not isinstance(value, dict) or value.get("status") != "received":
                raise ValueError("bad_pull_status")
            if value.get("decryption") != "not_checked" or value.get("retention") != "no_deletion":
                raise ValueError("bad_pull_scope")
            if report["backup"] is None or value.get("latest_backup") != report["backup"]["latest_backup"]:
                raise ValueError("different_snapshot")
            if value.get("freshness") != "pass":
                raise ValueError("pull_not_fresh")
        except (ValueError, TypeError):
            error = "invalid_pull_output"
    if error:
        report.update(status="fail", error_code=error)
    return report


def notify_mac(event, notifier=None):
    """Require the local native app to confirm authorization and acceptance."""
    if event not in ("failure", "recovery", "status_write_failed", "test") or notifier is None:
        return False
    try:
        result = subprocess.run([str(notifier), event], capture_output=True,
                                text=True, timeout=15, check=False)
        value = json.loads(result.stdout)
        return (result.returncode == 0 and isinstance(value, dict)
                and value.get("request_accepted") is True
                and value.get("authorization") == "authorized"
                and value.get("alerts_enabled") is True)
    except (OSError, ValueError, UnicodeError, subprocess.TimeoutExpired):
        return False


def notification_for(report, previous, notifier=None):
    event = "failure" if report["status"] == "fail" else "recovery" if previous.get("status") == "fail" else None
    old = previous.get("notification")
    if not isinstance(old, dict):
        old = {}
    if event == "failure" and previous.get("status") == "fail" and old.get("event") == event and old.get("request_status") == "accepted":
        return {"event": event, "request_status": "accepted", "sent_this_run": False, "user_receipt": "unconfirmed"}
    if event is None:
        return {"event": None, "request_status": "not_needed", "sent_this_run": False}
    accepted = notify_mac(event, notifier)
    return {"event": event, "request_status": "accepted" if accepted else "failed",
            "sent_this_run": True, "user_receipt": "unconfirmed"}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--transport", type=Path, required=True)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--database", default=None)
    parser.add_argument("--pull-host", default=None,
                        help="Opt-in Mac transfer before verifying the cached archive")
    parser.add_argument("--identity", type=Path)
    parser.add_argument("--known-hosts", type=Path)
    parser.add_argument("--ssh-binary", default="/usr/bin/ssh")
    parser.add_argument("--notify-mac", action="store_true", help="Opt-in local failure/recovery notifications")
    parser.add_argument("--mac-notifier", type=Path, help="Installed SORA Pilot Alerts executable")
    args = parser.parse_args(argv)
    if args.notify_mac and args.mac_notifier is None:
        parser.error("--notify-mac requires --mac-notifier")
    if args.notify_mac and sys.platform != "darwin":
        parser.error("Mac notifications require macOS")
    previous = {}
    if args.notify_mac:
        try:
            previous = json.loads(args.output.read_text())
            if not isinstance(previous, dict):
                previous = {}
        except (OSError, ValueError):
            pass
    if args.pull_host and (os.name != "posix" or not all((args.database, args.identity, args.known_hosts))):
        parser.error("pull requires POSIX, explicit database, identity and known-hosts")
    common = ["--root", str(args.root)]
    if args.database is not None:
        if not re.fullmatch(r"[a-z][a-z0-9_]{0,62}", args.database):
            parser.error("invalid database name")
        common += ["--database", args.database]
    pull_result = None
    if args.pull_host:
        try:
            pull_result = pull_with_timeout([
                sys.executable, "-I", "-B", str(args.transport), "pull", *common,
                "--host", args.pull_host, "--identity", str(args.identity),
                "--known-hosts", str(args.known_hosts), "--ssh-binary", args.ssh_binary])
        except (OSError, UnicodeError, subprocess.TimeoutExpired):
            pass
    try:
        result = subprocess.run([sys.executable, "-I", "-B", str(args.transport), "status", *common],
                                capture_output=True, text=True, timeout=120, check=False)
        checked = datetime.now(timezone.utc).isoformat()
        report = report_for(result.returncode, result.stdout, checked)
    except (OSError, UnicodeError, subprocess.TimeoutExpired):
        report = {"report_version": 1, "checked_at_utc": datetime.now(timezone.utc).isoformat(),
                  "status": "fail", "transport_exit_code": None,
                  "error_code": "status_process_failed", "backup": None}
    if args.pull_host:
        report = include_pull(report, pull_result, args.database)
    try:
        atomic_write(args.output, report)
    except (OSError, ValueError):
        if args.notify_mac:
            notify_mac("status_write_failed", args.mac_notifier)
        print("status_report_write_failed", file=sys.stderr)
        return 2
    if args.notify_mac:
        report["notification"] = notification_for(report, previous, args.mac_notifier)
        try:
            atomic_write(args.output, report)
        except (OSError, ValueError):
            notify_mac("status_write_failed", args.mac_notifier)
            print("status_report_write_failed", file=sys.stderr)
            return 2
        if report["notification"]["request_status"] == "failed":
            print("backup_notification_request_failed", file=sys.stderr)
            return 3
    print("backup_status_" + report["status"])
    return 0 if report["status"] == "pass" else 1


if __name__ == "__main__":
    raise SystemExit(main())
