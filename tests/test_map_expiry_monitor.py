"""No network or macOS permissions are needed for monitor contract tests."""
from datetime import datetime, timezone
import json
import subprocess

import pytest

from app import map_inputs
from app.api import map_data
from scripts import map_expiry_monitor as monitor


def at(day):
    return datetime.fromisoformat(day).replace(tzinfo=timezone.utc)


@pytest.fixture()
def events(monkeypatch):
    # Exercise refusal, deduplication and recovery with the original 2027 cutoff.
    monkeypatch.setattr(map_inputs, "TABLE_DIR", map_inputs.TABLE_DIR.parent / "2026-12-29")
    monkeypatch.setattr(map_inputs, "PINNED_MANIFEST_SHA256",
                        "980141dca3d284b7b602e350130d286214218ca355274648b81a29fee53873f0")
    monkeypatch.setattr(map_inputs, "_STATE", {})
    messages = []

    def advance(previous, day, accepted=True, fail=False):
        now = at(day)
        monkeypatch.setattr(map_inputs, "use_date", lambda: now.date())

        def read():
            if fail:
                raise TimeoutError()
            return map_data.map_countries()

        def send(action, report):
            messages.append(action)
            return accepted

        return monitor.step(previous, now, read, send)

    return messages, advance


def test_mac_refusal_does_not_consume_warning(events):
    messages, advance = events
    state = advance({}, "2026-12-29", False)
    assert state["notification"]["accepted_by_mac"] is False
    assert state["accepted"] == []
    state = advance(state, "2026-12-29")
    assert state["accepted"] == ["due", "2027-01-01", 3, 33, 32]
    assert "notification" not in advance(state, "2026-12-30")
    assert messages == ["due", "due"]


def test_interval_and_rollover(events):
    messages, advance = events
    state = {}
    for day in ("2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"):
        state = advance(state, day)
    assert messages == ["due", "due", "expired"]
    assert state["report"]["scored"] == 0
    assert state["report"]["expired"] == 33


def test_error_and_restoration(events):
    messages, advance = events
    state = advance({}, "2026-12-29")
    state = advance(state, "2026-12-29", fail=True)
    assert state["status"] == "check_failed" and "report" not in state
    state = advance(state, "2026-12-29")
    assert messages == ["due"]
    for _ in range(3):
        state = advance(state, "2026-12-29", fail=True)
    assert messages == ["due", "failure"]
    state = advance(state, "2026-12-29")
    assert messages == ["due", "failure", "due"]
    assert state["consecutive_failures"] == 0


def test_recovery_retries_until_accepted(monkeypatch):
    info = {"expired": 0, "table_sha256": "a" * 64, "total": 33, "scored": 32, "days": 61}
    monkeypatch.setattr(monitor.expiry, "check", lambda *args: info)
    state = {"accepted": ["failure"]}
    for delivered in (False, True):
        state = monitor.step(state, at("2026-12-29"), dict, lambda *args: delivered)
        assert state["notification"] == {"event": "recovery", "accepted_by_mac": delivered}
    assert "notification" not in monitor.step(state, at("2026-12-29"), dict, lambda *_: pytest.fail())
    assert monitor.classify(dict(info, scored=0)) == ["coverage", 0]
    with pytest.raises(ValueError):
        monitor.classify(dict(info, table_sha256=None))


@pytest.mark.parametrize("reply", [b'{}\n302 application/json', b'{}\n200 text/html',
                                    b'{"a":1,"a":2}\n200 application/json', b'[]\n204 application/json'])
def test_reject_ambiguous_or_unexpected_response(monkeypatch, reply):
    def fake(args, **kwargs):
        assert args[-1] == "https://sora-earth.online/api/v1/map/countries"
        assert "--location" not in args and "-L" not in args
        return subprocess.CompletedProcess(args, 0, stdout=reply)
    monkeypatch.setattr(monitor.subprocess, "run", fake)
    with pytest.raises(ValueError):
        monitor.fetch()


def test_local_status_persists_without_payload(tmp_path, monkeypatch):
    def fake(previous, now):
        return {"consecutive_failures": previous.get("consecutive_failures", 0) + 1}
    monkeypatch.setattr(monitor, "step", fake)
    path = tmp_path / "status.json"
    path.write_text("invalid")
    monitor.run(tmp_path)
    monitor.run(tmp_path)
    assert json.loads(path.read_text()) == {"consecutive_failures": 2}
    assert path.stat().st_mode & 0o077 == 0
