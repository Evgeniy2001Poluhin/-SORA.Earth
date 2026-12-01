"""Write one atomic JSON snapshot of the existing local encrypted-backup check.

Does not pull, decrypt or restore. Never includes the subprocess stderr/raw output.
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


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--transport", type=Path, required=True)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        result = subprocess.run([sys.executable, str(args.transport), "status", "--root", str(args.root)],
                                capture_output=True, text=True, timeout=120, check=False)
        checked = datetime.now(timezone.utc).isoformat()
        report = report_for(result.returncode, result.stdout, checked)
    except (OSError, UnicodeError, subprocess.TimeoutExpired):
        report = {"report_version": 1, "checked_at_utc": datetime.now(timezone.utc).isoformat(),
                  "status": "fail", "transport_exit_code": None,
                  "error_code": "status_process_failed", "backup": None}
    try:
        atomic_write(args.output, report)
    except (OSError, ValueError):
        print("status_report_write_failed", file=sys.stderr)
        return 2
    print("backup_status_" + report["status"])
    return 0 if report["status"] == "pass" else 1


if __name__ == "__main__":
    raise SystemExit(main())
