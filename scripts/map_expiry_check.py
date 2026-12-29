"""Offline validation and expiry summary for ``/api/v1/map/countries`` JSON.

This module intentionally has no project imports: it is safe to use from a
standalone Python 3.9 loader.
"""
import datetime as _dt
import math as _math
import re as _re

COUNTRIES = (
    "ISL", "SWE", "NOR", "FIN", "DNK", "CHE", "AUT", "BEL", "ESP",
    "ITA", "PRT", "POL", "CZE", "DEU", "FRA", "GBR", "NLD", "USA",
    "CAN", "MEX", "BRA", "ARG", "CHL", "JPN", "KOR", "CHN", "IND",
    "AUS", "NZL", "ZAF", "KEN", "ARE", "RUS",
)
INPUTS = ("renewable_share", "co2_per_capita", "gini_index",
          "gov_effectiveness", "hdi")
MAX_AGE = {"renewable_share": 5, "co2_per_capita": 5, "gini_index": 10,
           "gov_effectiveness": 3, "hdi": 3}
NOTICE_DAYS = 60
_SHA = _re.compile(r"^[0-9a-f]{64}$")


def _fail(message):
    raise ValueError(message)


def _date(value, label):
    if not isinstance(value, str):
        _fail("%s must be an ISO date" % label)
    try:
        parsed = _dt.date.fromisoformat(value)
    except (TypeError, ValueError):
        _fail("%s must be an ISO date" % label)
    if parsed.isoformat() != value:
        _fail("%s must use canonical YYYY-MM-DD" % label)
    return parsed


def _expiry(year, key):
    if not isinstance(year, str) or not _re.fullmatch(r"\d{4}", year):
        _fail("invalid year for %s" % key)
    value = int(year)
    if value < 1:
        _fail("invalid year for %s" % key)
    try:
        return _dt.date(value + MAX_AGE[key] + 1, 1, 1)
    except (ValueError, OverflowError):
        _fail("invalid year for %s" % key)


def check(payload, today):
    """Validate map response and return computed coverage/expiry summary.

    ``today`` is the caller's UTC calendar date. No server aggregate is trusted;
    per-country rows and per-input provenance are re-counted and checked.
    """
    if not isinstance(today, _dt.date) or isinstance(today, _dt.datetime):
        _fail("today must be datetime.date")
    if not isinstance(payload, dict):
        _fail("payload must be an object")
    rows = payload.get("countries")
    if not isinstance(rows, list) or len(rows) != len(COUNTRIES):
        _fail("countries must contain exactly 33 rows")
    by_code = {}
    for row in rows:
        if not isinstance(row, dict):
            _fail("country row must be an object")
        code = row.get("code")
        if code not in COUNTRIES or code in by_code:
            _fail("country codes must be the expected unique ISO3 set")
        by_code[code] = row
    if set(by_code) != set(COUNTRIES):
        _fail("country codes must be the expected unique ISO3 set")

    snapshot_value = payload.get("snapshot_date")
    if snapshot_value is not None:
        snapshot_date = _date(snapshot_value, "snapshot_date")
        snapshot = snapshot_date.isoformat()
    else:
        snapshot = None
    table_sha = payload.get("inputs_table_sha256")
    available = payload.get("table_available")
    if available is False:
        if table_sha is not None:
            _fail("unavailable table must not declare a table hash")
    elif available is True or available is None:
        if not isinstance(table_sha, str) or not _SHA.fullmatch(table_sha):
            _fail("available table needs a lowercase SHA-256 digest")
    else:
        _fail("table_available must be boolean when present")

    for field in ("inputs_table_sha256", "snapshot_date", "max_age_years"):
        expected = table_sha if field == "inputs_table_sha256" else (
            snapshot if field == "snapshot_date" else MAX_AGE
        )
        for row in rows:
            if field in row and row[field] != expected:
                _fail("country %s disagrees with table %s" % (row["code"], field))
    if payload.get("max_age_years", MAX_AGE) != MAX_AGE:
        _fail("max_age_years differs from the checked policy")

    scored = 0
    expiries = {}
    expired_countries = set()
    expired_fields = set()
    for code, row in by_code.items():
        if row.get("age_reference_date") != today.isoformat():
            _fail("country %s age_reference_date must equal today's UTC date" % code)
        inputs = row.get("inputs")
        missing = row.get("missing_inputs")
        reasons = row.get("input_reasons")
        if not isinstance(inputs, dict) or not isinstance(missing, list) or not isinstance(reasons, dict):
            _fail("country %s has malformed input completeness fields" % code)
        if any(key not in INPUTS for key in inputs) or any(key not in INPUTS for key in missing):
            _fail("country %s names an unknown input" % code)
        if len(set(missing)) != len(missing) or set(inputs).intersection(missing):
            _fail("country %s has inconsistent input/missing lists" % code)
        if set(inputs).union(missing) != set(INPUTS) or set(reasons) != set(missing):
            _fail("country %s input completeness does not cover all five inputs" % code)

        status = row.get("esg_status")
        score = row.get("esg")
        if status == "ok":
            if (missing or score is None or isinstance(score, bool)
                    or not isinstance(score, (int, float)) or not _math.isfinite(score)
                    or not 0 <= score <= 100):
                _fail("country %s has inconsistent scored status" % code)
            scored += 1
        elif status == "incomplete":
            if not missing or score is not None:
                _fail("country %s has inconsistent incomplete status" % code)
        else:
            _fail("country %s has unknown esg_status" % code)

        for key, entry in inputs.items():
            if not isinstance(entry, dict):
                _fail("country %s input %s must be an object" % (code, key))
            expiry = _expiry(entry.get("year"), key)
            year = int(entry["year"])
            if year > today.year:
                _fail("country %s input %s year is after the age reference date" % (code, key))
            if entry.get("age_years") != today.year - year or entry.get("max_age_years") != MAX_AGE[key]:
                _fail("country %s input %s age metadata disagrees with date/policy" % (code, key))
            declared = _date(entry.get("expires_at"), "%s.%s expires_at" % (code, key))
            if declared != expiry:
                _fail("country %s input %s expiry disagrees with year/policy" % (code, key))
            expiries.setdefault(expiry, {}).setdefault(code, set()).add(key)
            if expiry <= today:
                expired_countries.add(code)
                expired_fields.add(key)
            value = entry.get("value")
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not _math.isfinite(value):
                _fail("country %s input %s needs a finite numeric value" % (code, key))
            if (not isinstance(entry.get("source"), str) or not entry["source"]
                    or not isinstance(entry.get("release"), str) or not entry["release"]):
                _fail("country %s input %s needs source and release" % (code, key))

        for key in missing:
            reason = reasons[key]
            if not isinstance(reason, dict):
                _fail("country %s missing reason for %s must be an object" % (code, key))
            if reason.get("code") == "too_old":
                expiry = _expiry(reason.get("year"), key)
                year = int(reason["year"])
                if (year > today.year or reason.get("age_years") != today.year - year
                        or reason.get("max_age_years") != MAX_AGE[key]):
                    _fail("country %s too_old reason has inconsistent age" % code)
                declared = _date(reason.get("expires_at"), "%s.%s reason expires_at" % (code, key))
                if declared != expiry or expiry > today:
                    _fail("country %s too_old reason has inconsistent expiry" % code)
                expiries.setdefault(expiry, {}).setdefault(code, set()).add(key)
                expired_countries.add(code)
                expired_fields.add(key)

    if payload.get("total_countries", len(rows)) != len(rows):
        _fail("total_countries disagrees with country rows")
    if payload.get("scored_countries", scored) != scored:
        _fail("scored_countries disagrees with country rows")
    if "status_counts" in payload:
        counts = payload["status_counts"]
        if not isinstance(counts, dict) or counts.get("ok") != scored or counts.get("incomplete") != len(rows) - scored:
            _fail("status_counts disagrees with country rows")

    if expiries:
        deadline_date = min(expiries)
        deadline = deadline_date.isoformat()
        days = (deadline_date - today).days
        affected_by_code = expiries[deadline_date]
        expiring_fields = set().union(*affected_by_code.values())
        affected_codes = set(affected_by_code)
        losing = sum(1 for code in affected_codes if by_code[code].get("esg_status") == "ok")
    else:
        deadline, days, expiring_fields, affected_codes, losing = None, None, set(), set(), 0

    if payload.get("earliest_expiry", deadline) != deadline:
        _fail("earliest_expiry disagrees with country input expiries")
    if payload.get("days_to_earliest_expiry", days) != days:
        _fail("days_to_earliest_expiry disagrees with today and expiry")
    notice = days is not None and days <= NOTICE_DAYS
    if payload.get("expiry_notice_days", NOTICE_DAYS) != NOTICE_DAYS:
        _fail("expiry_notice_days differs from the checked 60-day policy")
    if payload.get("expiry_notice", notice) is not notice:
        _fail("expiry_notice disagrees with days to expiry")

    return {
        "total": len(rows),
        "scored": scored,
        "deadline": deadline,
        "days": days,
        "affected": len(affected_codes),
        "losing_score": losing,
        "inputs": [key for key in INPUTS if key in expiring_fields],
        "expired": len(expired_countries),
        "expired_inputs": [key for key in INPUTS if key in expired_fields],
        "snapshot": snapshot,
        "table_sha256": table_sha,
    }
