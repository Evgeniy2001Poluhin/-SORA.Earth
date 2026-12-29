"""Deterministic offline tests against both fixtures and the real map API."""
import copy
import datetime

import pytest

from scripts import map_expiry_check as expiry


TODAY = datetime.date(2026, 12, 29)


def _entry(key, year, as_of):
    return {"year": str(year), "age_years": as_of.year - year,
            "max_age_years": expiry.MAX_AGE[key],
            "expires_at": "%04d-01-01" % (year + expiry.MAX_AGE[key] + 1),
            "value": 0.5, "source": "fixture", "release": "fixture"}


def sample_payload(today=TODAY):
    sha = "a" * 64
    years = {"renewable_share": 2021, "co2_per_capita": 2021,
             "gini_index": 2016, "gov_effectiveness": 2023, "hdi": 2023}
    rows = []
    for code in expiry.COUNTRIES:
        entries = {key: _entry(key, year, today) for key, year in years.items()}
        missing = ["gini_index"] if code == "NZL" else []
        for key in missing:
            entries.pop(key)
        rows.append({"code": code, "esg": None if missing else 70,
                     "esg_status": "incomplete" if missing else "ok",
                     "missing_inputs": missing,
                     "input_reasons": {key: {"code": "no_observation"} for key in missing},
                     "inputs": entries, "age_reference_date": today.isoformat(),
                     "snapshot_date": "2026-10-18", "inputs_table_sha256": sha,
                     "max_age_years": expiry.MAX_AGE})
    return {"countries": rows, "total_countries": 33, "scored_countries": 32,
            "status_counts": {"ok": 32, "incomplete": 1}, "table_available": True,
            "snapshot_date": "2026-10-18", "inputs_table_sha256": sha,
            "max_age_years": expiry.MAX_AGE, "earliest_expiry": "2027-01-01",
            "days_to_earliest_expiry": (datetime.date(2027, 1, 1) - today).days,
            "expiry_notice_days": 60,
            "expiry_notice": (datetime.date(2027, 1, 1) - today).days <= 60}


def test_summary_from_complete_and_partial_inputs():
    result = expiry.check(sample_payload(), TODAY)
    assert result == {"total": 33, "scored": 32, "deadline": "2027-01-01",
                      "days": 3, "affected": 33, "losing_score": 32,
                      "inputs": list(expiry.INPUTS), "expired": 0,
                      "expired_inputs": [], "snapshot": "2026-10-18",
                      "table_sha256": "a" * 64}


def test_affected_counts_only_rows_with_input_at_exact_deadline():
    payload = sample_payload()
    for row in payload["countries"]:
        for key in expiry.INPUTS:
            if key in row["missing_inputs"]:
                continue
            row["inputs"][key] = _entry(key, {
                "renewable_share": 2022, "co2_per_capita": 2022,
                "gini_index": 2017, "gov_effectiveness": 2024, "hdi": 2024,
            }[key], TODAY)
    for code in ("DEU", "AUT"):
        row = next(item for item in payload["countries"] if item["code"] == code)
        row["inputs"]["renewable_share"] = _entry("renewable_share", 2021, TODAY)
    payload["earliest_expiry"] = "2027-01-01"
    payload["days_to_earliest_expiry"] = 3
    payload["expiry_notice"] = True
    result = expiry.check(payload, TODAY)
    assert result["deadline"] == "2027-01-01"
    assert result["affected"] == 2
    assert result["losing_score"] == 2
    assert result["inputs"] == ["renewable_share"]


@pytest.mark.parametrize("mutate", [
    lambda p: p["countries"].pop(),
    lambda p: p["countries"][0].update(code="XXX"),
    lambda p: p["countries"].append(copy.deepcopy(p["countries"][0])),
    lambda p: p["countries"][0].update(age_reference_date="2026-12-28"),
    lambda p: p.update(scored_countries=31),
    lambda p: p["countries"][0]["inputs"]["hdi"].update(expires_at="2027-01-02"),
    lambda p: p.update(inputs_table_sha256="bad"),
    lambda p: p.update(earliest_expiry="2027-01-02"),
    lambda p: p.update(days_to_earliest_expiry=4),
    lambda p: p.update(expiry_notice=False),
    lambda p: p["countries"][0].update(esg=101),
    lambda p: p["countries"][0]["inputs"]["hdi"].update(year="20xx"),
    lambda p: p["countries"][0]["inputs"]["hdi"].update(year="0000"),
])
def test_rejects_bad_codes_counts_dates_metadata_and_scores(mutate):
    payload = sample_payload()
    mutate(payload)
    with pytest.raises(ValueError):
        expiry.check(payload, TODAY)


def test_too_old_reason_contributes_expired_country_and_field():
    payload = sample_payload()
    row = payload["countries"][0]
    row["inputs"].pop("renewable_share")
    row["missing_inputs"] = ["renewable_share"]
    row["input_reasons"] = {"renewable_share": {
        "code": "too_old", "year": "2020", "age_years": 6,
        "max_age_years": 5, "expires_at": "2026-01-01"}}
    payload["earliest_expiry"] = "2026-01-01"
    payload["days_to_earliest_expiry"] = (datetime.date(2026, 1, 1) - TODAY).days
    payload["expiry_notice"] = True
    row["esg"] = None
    row["esg_status"] = "incomplete"
    payload["scored_countries"] = 31
    payload["status_counts"] = {"ok": 31, "incomplete": 2}
    result = expiry.check(payload, TODAY)
    assert result["expired"] == 1
    assert result["expired_inputs"] == ["renewable_share"]


def test_unavailable_table_has_no_deadline_or_scores():
    payload = sample_payload()
    payload.update(table_available=False, inputs_table_sha256=None, snapshot_date=None,
                   earliest_expiry=None, days_to_earliest_expiry=None, expiry_notice=False,
                   scored_countries=0, status_counts={"ok": 0, "incomplete": 33})
    for row in payload["countries"]:
        row.update(inputs={}, missing_inputs=list(expiry.INPUTS),
                   input_reasons={key: {"code": "table_unavailable"} for key in expiry.INPUTS},
                   esg=None, esg_status="incomplete", snapshot_date=None,
                   inputs_table_sha256=None)
        row.pop("max_age_years")
    result = expiry.check(payload, TODAY)
    assert result["scored"] == 0
    assert result["deadline"] is None and result["days"] is None
    assert result["affected"] == 0 and result["losing_score"] == 0


@pytest.fixture
def map_api(monkeypatch):
    from app import map_inputs
    from app.api import map_data

    state = map_inputs.load_table()
    assert state.table is not None, state.reason
    monkeypatch.setattr(map_inputs, "_STATE", {"state": state})

    def at(day):
        monkeypatch.setattr(map_inputs, "use_date", lambda: day)
        return map_data.map_countries()

    return at


def test_real_map_api_december_has_accurate_notice_and_deadline(map_api):
    payload = map_api(datetime.date(2026, 12, 29))
    result = expiry.check(payload, datetime.date(2026, 12, 29))
    assert payload["earliest_expiry"] == result["deadline"]
    assert payload["days_to_earliest_expiry"] == result["days"]
    assert payload["expiry_notice"] is (result["days"] <= 60)
    assert result["expired"] == 0


def test_real_map_api_january_2027_keeps_the_32_complete_scores(map_api):
    day = datetime.date(2027, 1, 1)
    result = expiry.check(map_api(day), day)
    assert (result["scored"], result["expired"], result["deadline"]) == (32, 0, "2029-01-01")


def test_real_map_api_january_reports_all_expired_and_no_scores(map_api):
    payload = map_api(datetime.date(2029, 1, 1))
    result = expiry.check(payload, datetime.date(2029, 1, 1))
    assert result["total"] == 33
    assert result["scored"] == 0
    assert result["expired"] == 33
    assert result["losing_score"] == 0
    assert "renewable_share" in result["expired_inputs"]
