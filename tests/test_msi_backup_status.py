"""The cached report must never turn malformed/stale/failed verification green."""
import json
import subprocess
from unittest.mock import patch

import pytest
from scripts.write_msi_backup_status import atomic_write, main, report_for

STAMP = "2026-12-01T11:00:00+00:00"
BASE = {"latest_backup": "20261201T033000Z", "verified_completed_count": 1,
        "completed_directory_count": 23, "backup_age_seconds": 27000,
        "freshness": "pass", "decryption": "not_checked", "scope": "latest encrypted backup only"}


def test_fresh_is_green_without_claiming_decryption():
    value = report_for(0, json.dumps(BASE), STAMP)
    assert value["status"] == "pass"
    assert value["backup"] == BASE
    assert value["checked_at_utc"] == STAMP
    assert value["backup"]["decryption"] == "not_checked"


@pytest.mark.parametrize("rc,raw,error", [
    (0, json.dumps(BASE) + "\nstatus_rc=0\n" + STAMP, "invalid_status_output"),
    (0, "backup_transport_failed", "invalid_status_output"),
    (1, json.dumps(BASE), "transport_failed"),
    (0, json.dumps(BASE | {"freshness": "fail", "backup_age_seconds": 100000}), "backup_stale"),
    (0, json.dumps(BASE | {"freshness": "pass", "backup_age_seconds": 100000}), "invalid_status_output"),
    (0, json.dumps(BASE | {"backup_age_seconds": float("nan")}), "invalid_status_output"),
    (0, json.dumps(BASE | {"verified_completed_count": True}), "invalid_status_output"),
    (0, json.dumps(BASE | {"decryption": "verified"}), "invalid_status_output"),
    (0, json.dumps(BASE | {"latest_backup": "20261301T033000Z"}), "invalid_status_output"),
    (0, "{}", "invalid_status_output"),
])
def test_fail_closed(rc, raw, error):
    value = report_for(rc, raw, STAMP)
    assert value["status"] == "fail"
    assert value["error_code"] == error


def test_atomic_replace_failure_preserves_previous_snapshot(tmp_path):
    target = tmp_path / "status.json"
    target.write_text('{"previous":true}\n')
    with patch("scripts.write_msi_backup_status.os.replace", side_effect=OSError("disk failure")):
        with pytest.raises(OSError):
            atomic_write(target, {"new": True})
    assert json.loads(target.read_text()) == {"previous": True}
    assert list(tmp_path.glob(".status-*")) == []


def test_main_writes_clean_json_and_propagates_stale(tmp_path):
    transport = tmp_path / "transport.py"
    transport.write_text("import json\nprint(" + repr(json.dumps(BASE | {"backup_age_seconds": 100000, "freshness": "fail"})) + ")\n")
    target = tmp_path / "status.json"
    assert main(["--transport", str(transport), "--root", str(tmp_path), "--output", str(target)]) == 1
    value = json.loads(target.read_text())
    assert value["error_code"] == "backup_stale"
    assert value["transport_exit_code"] == 0


def test_process_timeout_produces_failure_report_without_native_error(tmp_path):
    target = tmp_path / "status.json"
    with patch("scripts.write_msi_backup_status.subprocess.run", side_effect=subprocess.TimeoutExpired("private path", 120)):
        assert main(["--transport", "unused", "--root", str(tmp_path), "--output", str(target)]) == 1
    text = target.read_text()
    assert "private path" not in text
    assert json.loads(text)["error_code"] == "status_process_failed"


def test_main_write_failure_is_nonzero_and_preserves_old_snapshot(tmp_path):
    target = tmp_path / "status.json"
    target.write_text('{"previous":true}\n')
    completed = subprocess.CompletedProcess(args=[], returncode=0, stdout=json.dumps(BASE))
    with patch("scripts.write_msi_backup_status.subprocess.run", return_value=completed), patch("scripts.write_msi_backup_status.os.replace", side_effect=OSError("full disk")):
        assert main(["--transport", "unused", "--root", str(tmp_path), "--output", str(target)]) == 2
    assert json.loads(target.read_text()) == {"previous": True}
