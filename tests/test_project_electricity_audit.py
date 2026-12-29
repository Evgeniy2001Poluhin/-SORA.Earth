"""Regression checks for the pinned 2026-12-29 public electricity comparison."""
import csv
from decimal import Decimal
import io
import json
from pathlib import Path

import pytest

from app.country_benchmarks import BENCHMARKS
from app.countries import COUNTRIES
from app.schemas import ProjectInput
from scripts.audit_project_electricity import ISO, YEARS, extract, percent, world_bank
from scripts.project_electricity_impact import PRESETS, read_inputs, scores

FOLDER = Path(__file__).resolve().parents[1] / "docs" / "electricity"
INPUTS = FOLDER / "inputs.csv"


def test_reconcile_years_without_guessing_an_origin():
    rows = read_inputs(INPUTS)
    assert len(rows) == len(set(ISO.values())) == 27
    matches = {}
    for r in rows:
        possible = [str(y) for y in YEARS if r[f"wdi_{y}"]
                    and round(percent(r[f"wdi_{y}"]), 1) == percent(r["legacy_pct"])]
        assert "|".join(possible) == r["compatible_years"]
        if possible:
            matches[r["iso3"]] = possible
    assert matches == {"AFG": ["2021"], "DZA": ["2020"], "BRA": ["2020"],
                       "FIN": ["2021"], "ITA": ["2021"], "JPN": ["2020"]}
    assert [(r["iso3"], r["wdi_last_year"]) for r in rows if r["wdi_last_year"] != "2021"] == [("ALB", "2011")]
    assert [(r["iso3"], r["ember_2024"]) for r in rows if r["ember_2024_valid"] != "1"] == [("ALB", "100.005")]
    assert {r["iso3"] for r in rows if not r["ember_2025"]} == {"AFG", "DZA"}


def test_only_confirmed_sources_are_claimed():
    from app.main import _project_scores

    for country, details in COUNTRIES.items():
        history = []
        _project_scores(ProjectInput(region=country), details["region"], history)
        item = next(i for i in history[0]["calculation_values"] if i["name"] == "renewable_share")
        assert item["value"] == BENCHMARKS[country]["renewable_share"]
        assert item["retrieved_at"] is None
        if country == "Finland":
            assert (item["status"], item["source"], item["period"]) == ("known", "World Bank", 2021)
        else:
            assert (item["status"], item["source"]) == ("unknown", None)


def test_paired_score_table_and_no_benchmark_changes():
    original = {key: value.copy() for key, value in BENCHMARKS.items()}
    rows = read_inputs(INPUTS)
    result = [record for preset in PRESETS for record in scores(rows, preset)]
    assert len({(r["preset"], r["iso3"]) for r in result}) == 189
    assert BENCHMARKS == original
    for r in result:
        if r["iso3"] == "ALB":
            assert r["legacy_to_wdi_2021"] is r["wdi_to_irena_2021"] is None
        else:
            parts = (r["legacy_to_wdi_2021"], r["wdi_to_irena_2021"], r["irena_2021_to_2024"])
            assert sum(Decimal(str(v)) for v in parts) == Decimal(str(r["delta"]))
    buf = io.StringIO()
    out = csv.DictWriter(buf, fieldnames=result[0].keys(), lineterminator="\n")
    out.writeheader()
    out.writerows(result)
    assert buf.getvalue() == (FOLDER / "impact.csv").read_text(encoding="utf-8")


@pytest.mark.parametrize("key,wrong", [
    ("country", "Albania"), ("iso3", "DEU"), ("legacy_pct", "1.2"),
    ("irena_2024", "100.005"), ("irena_2021", "NaN"), ("irena_2024", ""),
    ("wdi_last_year", "2011"), ("wdi_last_pct", "32.3"),
])
def test_bad_country_or_observation_stops_replay(tmp_path, key, wrong):
    rows = read_inputs(INPUTS)
    rows[0][key] = wrong
    changed = tmp_path / "changed.csv"
    with changed.open("w", newline="") as output:
        out = csv.DictWriter(output, fieldnames=rows[0].keys())
        out.writeheader()
        out.writerows(rows)
    with pytest.raises(ValueError):
        read_inputs(changed)


def test_another_series_or_duplicate_observation_cannot_enter(tmp_path):
    path = tmp_path / "wdi.json"
    item = {"indicator": {"id": "EG.FEC.RNEW.ZS"}, "countryiso3code": "FIN", "date": "2021", "value": 52.9}
    for series, reason in [("EG.FEC.RNEW.ZS", "Not renewable electricity"), ("EG.ELC.RNEW.ZS", "Duplicate")]:
        item["indicator"]["id"] = series
        path.write_text(json.dumps([{"sourceid": "2", "total": 2, "pages": 1}, [item, item]]))
        with pytest.raises(ValueError, match=reason):
            world_bank(path)
    with pytest.raises(ValueError, match="Release differs"):
        list(extract(tmp_path))
