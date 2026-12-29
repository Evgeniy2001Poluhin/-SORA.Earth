"""The December bundle must hold across New Year without extending any input's lifetime."""
import json
from datetime import date

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import map_inputs
from app.api import map_data

TABLE = "c2365b01455400ef6b802a3e6e2d8f6ab8486b83b0aeaded54ae1ba2cd538f6d"
MANIFEST = "e0f7bf9e74d8b987973e758981c6b5bde518a09570542ae9cde627f98b584769"
SDG = "0ee5b0dd8b0164b9c38b52832d98e1fb4805fa0b7b5593fb35d7c51efac56975"


def test_december_pin_is_the_reviewed_five_input_bundle():
    state = map_inputs.load_table()
    assert state.reason is None
    table = state.table
    assert (table.table_sha256, table.manifest_sha256) == (TABLE, MANIFEST)
    assert table.snapshot_date == "2026-12-29"
    assert set(table.rows) == {c["code"] for c in map_data.COUNTRIES}
    assert map_inputs.MAX_AGE_YEARS == {
        "renewable_share": 5, "co2_per_capita": 5, "gini_index": 10, "hdi": 3, "gov_effectiveness": 3,
    }
    doc = json.loads((map_inputs.TABLE_DIR / map_inputs.TABLE_NAME).read_bytes())
    assert doc["snapshot"]["iea_renewables"]["sha256"] == SDG
    assert doc["snapshot"]["manifest_sha256"] == "9907f2b0b357167aad812e71812f9ca116c05a9a3a296d01662c8f6b3f5ac68d"
    for row in table.rows.values():
        inputs = row["inputs"]
        energy = inputs["renewable_share"]
        assert energy["year"] == "2023" and energy["unit"] == "% (of total final energy consumption)"
        assert "IEA" in energy["source"] and "SDG 7.2.1" in energy["source"]
        assert energy["release"] == "28 Sep 2026 · CC BY 4.0"
        assert energy["attribution"]["url"].endswith("&indicator=SDG72")
        assert "SORA.Earth" in energy["attribution"]["notice"]
        assert inputs["hdi"]["year"] == "2025" and 0 < inputs["hdi"]["value"] <= 1
        assert inputs["gov_effectiveness"]["year"] == "2025"
        assert inputs["co2_per_capita"]["year"] == "2024"
    assert table.rows["CHN"]["inputs"]["renewable_share"]["value"] == 14.21
    assert table.rows["GBR"]["inputs"]["renewable_share"]["value"] == 15.23


@pytest.mark.parametrize("day, scored, notice", [
    ("2026-12-31", 32, False), ("2027-01-01", 32, False),
    ("2028-11-01", 32, False), ("2028-11-02", 32, True),
    ("2028-12-31", 32, True), ("2029-01-01", 0, True),
])
def test_map_list_detail_cutoffs_and_warning_window(monkeypatch, day, scored, notice):
    monkeypatch.setattr(map_inputs, "_STATE", {})
    monkeypatch.setattr(map_inputs, "use_date", lambda: date.fromisoformat(day))
    api = FastAPI()
    api.include_router(map_data.router, prefix="/api/v1")
    route = "/api/v1/map/countries"
    with TestClient(api) as client:
        listing = client.get(route).json()
        assert listing["inputs_table_sha256"] == TABLE and listing["inputs_manifest_sha256"] == MANIFEST
        assert listing["earliest_expiry"] == "2029-01-01"
        assert listing["expiry_notice"] is notice
        assert listing["scored_countries"] == scored
        from scripts.map_expiry_check import check
        from scripts.map_expiry_monitor import classify
        report = check(listing, date.fromisoformat(day))
        alert = classify(report)
        assert (alert[0] if alert else None) == ("expired" if not scored else "due" if notice else None)
        assert report["losing_score"] == scored
        assert sum(len(c["inputs"]) for c in listing["countries"]) == (164 if scored else 64)
        assert len(listing["countries"]) == 33
        for row in listing["countries"]:
            detail = client.get(route + "/" + row["code"]).json()
            assert row == {key: detail[key] for key in row}
            assert row["age_reference_date"] == day
            if scored:
                credit = row["inputs"]["renewable_share"]["attribution"]
                assert credit["licence_url"] == "https://www.iea.org/terms/creative-commons-cc-licenses"
                assert "not endorsed" in credit["notice"]
            missing = {"gini_index"} if row["code"] == "NZL" else set()
            if not scored:
                missing.update(("hdi", "gov_effectiveness", "renewable_share"))
                if row["code"] == "ARE":
                    missing.add("gini_index")
            assert set(row["missing_inputs"]) == missing
            assert set(row["inputs"]) == set(map_inputs.INPUT_KEYS) - missing
            assert (row["esg"] is None) == bool(missing)
            assert all(i["expires_at"] > day for i in row["inputs"].values())


def test_extract_matches_every_country_and_changes_only_renewables():
    from scripts import build_map_inputs as build
    iea = build.iea
    path = map_inputs.TABLE_DIR.parent / "sources" / "iea-sdg72-2023.csv"
    series, receipt = iea.load(path, "2026-12-29")
    assert receipt["sha256"] == SDG
    assert len({obs["2023"]["attribution"]["url"] for obs in series.values()}) == 33
    assert "?country=CHINA&" in series["CHN"]["2023"]["attribution"]["url"]
    assert "?country=UK&" in series["GBR"]["2023"]["attribution"]["url"]
    reserve = json.loads((path.parents[1] / "2026-12-29" / map_inputs.TABLE_NAME).read_bytes())
    active = map_inputs.load_table().table
    for row in reserve["countries"]:
        iso = row["iso3"]
        for key, old in row["inputs"].items():
            new = active.rows[iso]["inputs"][key]
            if key == "renewable_share":
                assert new == {**series[iso]["2023"], "year": "2023", "age_years": 3}
                assert 0 <= new["value"] <= 100
            else:
                assert old == new


def test_reject_swapped_duplicated_or_missing_country_and_wrong_release(tmp_path):
    from scripts import build_map_inputs as build
    path = map_inputs.TABLE_DIR.parent / "sources" / "iea-sdg72-2023.csv"
    raw = path.read_bytes()
    target = tmp_path / "iea.csv"
    first, rest = raw.split(b"\n", 1)
    for bad in (rest, first + b"\n" + raw, raw.replace(b"CHINA,", b"CHINAHK,"),
                raw.replace(b"58.92", b"58.93"), raw.replace(b"58.92", b"nan")):
        target.write_bytes(bad)
        with pytest.raises(build.snap.SnapshotError, match="unreviewed"):
            build.iea.load(target, "2026-12-29")
    with pytest.raises(build.snap.SnapshotError, match="different snapshot"):
        build.iea.load(path, "2026-12-30")


def test_monitor_recovers_once_after_renewables_refresh(monkeypatch):
    from datetime import datetime, timezone
    from scripts import map_expiry_monitor as monitor

    def advance(state, day):
        now = datetime.fromisoformat(day).replace(tzinfo=timezone.utc)
        monkeypatch.setattr(map_inputs, "use_date", lambda: now.date())
        return monitor.step(state, now, map_data.map_countries, lambda action, report: log.append(action) or True)

    monkeypatch.setattr(map_inputs, "_STATE", {})
    log = []
    state = {"accepted": ["due", "2027-01-01", 3, 33, 32]}
    for day in ("2026-12-29", "2026-12-31", "2027-01-01", "2028-11-01"):
        state = advance(state, day)
        assert state["status"] == "ok"
    assert log == ["recovery"]
    for day in ("2028-11-02", "2028-11-03", "2028-12-31", "2029-01-01", "2029-01-02"):
        state = advance(state, day)
    assert log == ["recovery", "due", "due", "expired"]
    assert state["report"]["scored"] == 0


@pytest.mark.parametrize("day", ["2026-12-29", "2026-12-31", "2027-01-01"])
def test_iea_switch_and_rollback(day, monkeypatch):
    root = map_inputs.TABLE_DIR.parent
    active = map_inputs.TABLE_DIR
    old_pin = "5d133d3bf441092b9a1739a6ca2b1501327b493efd60609a52af2f10db027acf"
    monkeypatch.setattr(map_inputs, "use_date", lambda: date.fromisoformat(day))

    def restarted(directory, pin):
        monkeypatch.setattr(map_inputs, "_STATE", {})
        monkeypatch.setattr(map_inputs, "TABLE_DIR", directory)
        monkeypatch.setattr(map_inputs, "PINNED_MANIFEST_SHA256", pin)
        result = map_data.map_countries()
        assert len(result["countries"]) == 33
        for country in result["countries"]:
            detail = map_data.country_detail(country["code"])
            assert country == {k: detail[k] for k in country}
        return result

    before = restarted(root / "2026-10-18", old_pin)
    assert before["scored_countries"] == (0 if day >= "2027-01-01" else 32)
    assert restarted(active, old_pin)["scored_countries"] == 0
    candidate = restarted(active, MANIFEST)
    assert candidate["scored_countries"] == 32
    assert sum(len(c["inputs"]) for c in candidate["countries"]) == 164
    assert restarted(root / "2026-10-18", old_pin) == before


def test_published_comparison_separates_revision_from_time_change():
    import csv
    import hashlib
    from decimal import Decimal
    from pathlib import Path

    root = Path(__file__).resolve().parents[1]
    inputs = root / "data/map_inputs"
    archive = json.loads((inputs / "2026-10-18/map_inputs.json").read_bytes())
    wdi = {c["iso3"]: c["inputs"]["renewable_share"] for c in archive["countries"]}
    with (root / "docs/map-scores-2026-12-29.csv").open(encoding="utf-8-sig", newline="") as src:
        scores = list(csv.DictReader(src))
    by_code = {row["ISO3"]: row for row in scores}
    assert len(scores) == len(by_code) == 33 and set(by_code) == set(wdi)
    # Digest of the 33 ISO3,2021,2022,2023 rows extracted from the same
    # IEA charts, in the order of the pinned 2023 observations.
    history = []
    with (inputs / "sources/iea-sdg72-2023.csv").open(encoding="ascii") as src:
        for code, selector, observed in csv.reader(src):
            row = by_code[code]
            old = Decimal(row["ВИЭ Всемирный банк 2021 %"])
            assert wdi[code]["year"] == "2021" and "World Bank" in wdi[code]["source"]
            assert old == Decimal(str(wdi[code]["value"]))
            series = [row[f"ВИЭ IEA {year} %"] for year in (2021, 2022, 2023)]
            history.append(",".join([code, *series]) + "\n")
            first, _, last = map(Decimal, series)
            assert last == Decimal(observed)
            assert f"?country={selector}&" in row["Ряд IEA SDG 7.2.1"]
            assert Decimal(row["ВИЭ смена источника в 2021 п.п."]) == first - old
            assert Decimal(row["ВИЭ изменение в ряду IEA 2021–2023 п.п."]) == last - first
    assert hashlib.sha256("".join(history).encode("ascii")).hexdigest() == (
        "57ae6d04030d12afce6b06c8443ec9e43ab8f18c0f06bff2f18b1836c502e6b8"
    )
