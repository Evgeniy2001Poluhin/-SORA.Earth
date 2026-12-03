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


PULL = {"status": "received", "latest_backup": BASE["latest_backup"],
        "freshness": "pass", "decryption": "not_checked", "retention": "no_deletion"}


@pytest.mark.parametrize("rc,raw,error", [
    (0, json.dumps(PULL), None),
    (1, json.dumps(PULL), "pull_failed"),
    (0, "not-json", "invalid_pull_output"),
    (0, json.dumps(PULL | {"latest_backup": "20261130T033000Z"}), "invalid_pull_output"),
    (0, json.dumps(PULL | {"status": "failed"}), "invalid_pull_output"),
    (0, json.dumps(PULL | {"decryption": "verified"}), "invalid_pull_output"),
])
def test_mac_pull_cannot_be_hidden_by_fresh_cached_archive(rc, raw, error):
    from scripts.write_msi_backup_status import include_pull
    report = report_for(0, json.dumps(BASE), STAMP)
    result = include_pull(report, subprocess.CompletedProcess([], rc, stdout=raw), "sora_pilot")
    assert result["status"] == ("pass" if error is None else "fail")
    assert result["error_code"] == error
    assert result["database"] == "sora_pilot"
    assert result["pull_exit_code"] == rc
    assert result["backup"] == BASE


def test_mac_timeout_cannot_be_hidden_by_cache(tmp_path):
    target = tmp_path / "status.json"
    completed = subprocess.CompletedProcess([], 0, stdout=json.dumps(BASE))
    with patch("scripts.write_msi_backup_status.pull_with_timeout", side_effect=subprocess.TimeoutExpired("private", 1200)), patch("scripts.write_msi_backup_status.subprocess.run", return_value=completed):
        assert main(["--transport", "unused", "--root", str(tmp_path), "--output", str(target),
                     "--pull-host", "test", "--identity", "key", "--known-hosts", "known", "--database", "sora_pilot"]) == 1
    report = json.loads(target.read_text())
    assert report["error_code"] == "pull_process_failed"
    assert report["pull_exit_code"] is None
    assert "private" not in target.read_text()


@pytest.mark.parametrize("pull_rc", [0, 1])
def test_mac_cli_executes_real_pull_then_explicit_database_status(tmp_path, pull_rc):
    transport = tmp_path / "transport.py"
    transport.write_text("import sys\nassert sys.argv[sys.argv.index('--database')+1]=='sora_pilot'\n"
                         + "if sys.argv[1]=='pull':\n print(" + repr(json.dumps(PULL)) + ")\n sys.exit(" + str(pull_rc) + ")\n"
                         + "print(" + repr(json.dumps(BASE)) + ")\n")
    target = tmp_path / "status.json"
    assert main(["--transport", str(transport), "--root", str(tmp_path), "--output", str(target),
                 "--pull-host", "test", "--identity", "key", "--known-hosts", "known", "--database", "sora_pilot"]) == pull_rc
    assert json.loads(target.read_text())["status"] == ("pass" if pull_rc == 0 else "fail")


def test_mac_timeout_kills_transfer_process_group():
    from scripts.write_msi_backup_status import pull_with_timeout
    import signal
    from unittest.mock import Mock
    process = Mock(pid=1234)
    process.communicate.side_effect = [subprocess.TimeoutExpired("private", 1200), ("", "")]
    with patch("scripts.write_msi_backup_status.subprocess.Popen", return_value=process), patch("scripts.write_msi_backup_status.os.killpg") as kill:
        with pytest.raises(subprocess.TimeoutExpired):
            pull_with_timeout(["test"])
    kill.assert_called_once_with(1234, signal.SIGKILL)
    assert process.communicate.call_count == 2



def test_mac_failure_alert_is_not_claimed_as_received_and_deduplicates():
    from scripts.write_msi_backup_status import notification_for
    with patch("scripts.write_msi_backup_status.notify_mac", return_value=True) as send:
        first = notification_for({"status":"fail"}, {"status":"pass"})
        second = notification_for({"status":"fail"}, {"status":"fail", "notification":first})
    assert first["user_receipt"] == "unconfirmed"
    assert second["sent_this_run"] is False
    assert send.call_count == 1


def test_mac_failed_notification_is_retried_and_not_reported_as_delivered():
    from scripts.write_msi_backup_status import notification_for
    old = {"status":"fail", "notification":{"event":"failure", "request_status":"failed"}}
    with patch("scripts.write_msi_backup_status.notify_mac", return_value=False):
        report = notification_for({"status":"fail"}, old)
    assert report["request_status"] == "failed"
    assert report["user_receipt"] == "unconfirmed"


def test_mac_recovery_notification_only_after_failed_backup():
    from scripts.write_msi_backup_status import notification_for
    with patch("scripts.write_msi_backup_status.notify_mac", return_value=True) as send:
        assert notification_for({"status":"pass"}, {})["request_status"] == "not_needed"
        assert notification_for({"status":"pass"}, {"status":"fail"})["event"] == "recovery"
    send.assert_called_once_with("recovery", None)


def test_mac_notification_failure_is_visible_in_report_and_process_result(tmp_path):
    target = tmp_path / "status.json"
    failed = subprocess.CompletedProcess([], 1, stdout="bad")
    with patch("scripts.write_msi_backup_status.sys.platform", "darwin"), patch("scripts.write_msi_backup_status.subprocess.run", return_value=failed), patch("scripts.write_msi_backup_status.notify_mac", return_value=False):
        assert main(["--transport", "unused", "--root", str(tmp_path), "--output", str(target), "--notify-mac", "--mac-notifier", "unused"]) == 3
    report = json.loads(target.read_text())
    assert report["status"] == "fail"
    assert report["notification"]["request_status"] == "failed"


def test_mac_status_storage_failure_sends_distinct_alert(tmp_path):
    with patch("scripts.write_msi_backup_status.sys.platform", "darwin"), patch("scripts.write_msi_backup_status.subprocess.run", return_value=subprocess.CompletedProcess([], 0, stdout=json.dumps(BASE))), patch("scripts.write_msi_backup_status.atomic_write", side_effect=OSError()), patch("scripts.write_msi_backup_status.notify_mac", return_value=True) as send:
        assert main(["--transport", "unused", "--root", str(tmp_path), "--output", str(tmp_path/"status.json"), "--notify-mac", "--mac-notifier", "unused"]) == 2
    send.assert_called_once_with("status_write_failed", __import__("pathlib").Path("unused"))



def test_mac_previous_notification_corruption_cannot_crash_or_copy_unrelated_fields():
    from scripts.write_msi_backup_status import notification_for
    with patch("scripts.write_msi_backup_status.notify_mac", return_value=True):
        assert notification_for({"status":"fail"}, {"status":"fail", "notification":"broken"})["request_status"] == "accepted"
    result = notification_for({"status":"fail"}, {"status":"fail", "notification":{"event":"failure", "request_status":"accepted", "unrelated":"do not copy"}})
    assert "unrelated" not in result


@pytest.mark.parametrize("rc,payload,expected", [
    (0, {"request_accepted":True,"authorization":"authorized","alerts_enabled":True}, True),
    (0, {"request_accepted":True,"authorization":"denied","alerts_enabled":False}, False),
    (0, {"request_accepted":True,"authorization":"authorized","alerts_enabled":False}, False),
    (1, {"request_accepted":True,"authorization":"authorized","alerts_enabled":True}, False),
    (0, {}, False),
])
def test_native_alert_bridge_requires_permission_not_just_success_exit(rc,payload,expected):
    from scripts.write_msi_backup_status import notify_mac
    with patch("scripts.write_msi_backup_status.subprocess.run", return_value=subprocess.CompletedProcess([],rc,stdout=json.dumps(payload))) as run:
        assert notify_mac("test", "native-helper") is expected
    assert run.call_args.args[0] == ["native-helper", "test"]


def test_native_alert_bridge_does_not_accept_empty_applescript_success():
    from scripts.write_msi_backup_status import notify_mac
    with patch("scripts.write_msi_backup_status.subprocess.run", return_value=subprocess.CompletedProcess([],0,stdout="")):
        assert notify_mac("test", "native-helper") is False
