"""December WDI/UNDP reserve build. New HDI alone cannot restore the country score."""
from datetime import date

import pytest

from app import map_inputs
from app.api import map_data


@pytest.mark.parametrize("day, scored, usable", [
    ("2026-12-31", 32, 164),
    ("2027-01-01", 0, 131),
])
def test_wdi_only_preserves_indicators_but_withholds_expired_scores(day, scored, usable, monkeypatch):
    monkeypatch.setattr(map_inputs, "_STATE", {})
    monkeypatch.setattr(map_inputs, "use_date", lambda: date.fromisoformat(day))
    monkeypatch.setattr(map_inputs, "TABLE_DIR", map_inputs.TABLE_DIR.parent / "2026-12-29")
    monkeypatch.setattr(map_inputs, "PINNED_MANIFEST_SHA256",
                        "980141dca3d284b7b602e350130d286214218ca355274648b81a29fee53873f0")
    result = map_data.map_countries()
    assert result["inputs_table_sha256"] == "af00f96659b976a623566f9d0a210eac0eaf17d35f356c4fd77e344b2413dec2"
    assert result["inputs_manifest_sha256"] == "980141dca3d284b7b602e350130d286214218ca355274648b81a29fee53873f0"
    assert result["snapshot_date"] == "2026-12-29"
    assert result["earliest_expiry"] == "2027-01-01"
    assert result["expiry_notice"] is True
    assert len(result["countries"]) == 33 and result["scored_countries"] == scored
    assert sum(len(c["inputs"]) for c in result["countries"]) == usable
    for row in result["countries"]:
        assert row["inputs"]["hdi"]["year"] == "2025"
        assert ("gini_index" in row["missing_inputs"]) == (row["code"] == "NZL")
        if scored:
            assert row["inputs"]["renewable_share"]["year"] == "2021"
            assert "EG.FEC.RNEW.ZS" in row["inputs"]["renewable_share"]["source"]
        else:
            assert row["input_reasons"]["renewable_share"]["code"] == "too_old"
            assert row["renewable_share_pct"] is row["esg"] is row["band"] is None
        detail = map_data.country_detail(row["code"])
        assert all(detail[k] == v for k, v in row.items())


@pytest.mark.parametrize("day, usable, scored, changed", [
    ("2026-12-29", (164, 164), 32, {"AUS", "ITA", "RUS", "SWE", "ZAF"}),
    ("2026-12-31", (164, 164), 32, {"AUS", "ITA", "RUS", "SWE", "ZAF"}),
    ("2027-01-01", (98, 131), 0, set()),
])
def test_restore_prior_pin_and_table_together(day, usable, scored, changed, monkeypatch):
    """Simulate a restart with each reviewed table. Never modify the data on disk."""
    from scripts.map_expiry_check import check

    today = date.fromisoformat(day)
    monkeypatch.setattr(map_inputs, "use_date", lambda: today)
    root = map_inputs.TABLE_DIR.parent
    releases = {
        "2026-10-18": "5d133d3bf441092b9a1739a6ca2b1501327b493efd60609a52af2f10db027acf",
        "2026-12-29": "980141dca3d284b7b602e350130d286214218ca355274648b81a29fee53873f0",
    }

    def start(snapshot, expected_inputs):
        monkeypatch.setattr(map_inputs, "_STATE", {})
        monkeypatch.setattr(map_inputs, "TABLE_DIR", root / snapshot)
        monkeypatch.setattr(map_inputs, "PINNED_MANIFEST_SHA256", releases[snapshot])
        payload = map_data.map_countries()
        summary = check(payload, today)
        assert summary["snapshot"] == snapshot and summary["scored"] == scored
        assert summary["expired"] == (0 if scored else 33)
        assert summary["losing_score"] == scored
        assert sum(len(c["inputs"]) for c in payload["countries"]) == expected_inputs
        for c in payload["countries"]:
            detail = map_data.country_detail(c["code"])
            assert all(detail[k] == v for k, v in c.items())
        return payload

    prior = start("2026-10-18", usable[0])
    candidate = start("2026-12-29", usable[1])
    before = {c["code"]: c["esg"] for c in prior["countries"]}
    assert {c["code"] for c in candidate["countries"] if c["esg"] != before[c["code"]]} == changed
    assert start("2026-10-18", usable[0]) == prior
