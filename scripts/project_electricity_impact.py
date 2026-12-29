"""Paired sensitivity test for the seven Evaluate page examples, without saving projects.

Call from an offline environment. The comparison never replaces the live catalogue.
The experimental probability model is outside the arithmetic below.
"""
import csv
import sys
from decimal import Decimal
from tempfile import TemporaryDirectory
from pathlib import Path

from app.countries import COUNTRIES
from app.country_benchmarks import BENCHMARKS

# id, category, budget in USD, tonnes/year, social input, months
PRESETS = [
    ("solar", "Solar Energy", 150000, 340, 9, 18),
    ("wind", "Wind Energy", 280000, 620, 8, 24),
    ("refo", "Reforestation", 80000, 280, 7, 36),
    ("water", "Water Treatment", 120000, 180, 9, 20),
    ("ev", "EV Infrastructure", 450000, 780, 7, 28),
    ("waste", "Waste Recycling", 95000, 240, 8, 16),
    ("pilot-solar", "Solar Energy", 100000, 150, 7, 24),
]


def read_inputs(path):
    from scripts.audit_project_electricity import ISO, YEARS, percent

    with path.open(encoding="utf-8-sig", newline="") as src:
        rows = list(csv.DictReader(src))
    if len(rows) != len(COUNTRIES) or {r["country"] for r in rows} != set(COUNTRIES):
        raise ValueError("Missing or repeated project country")
    for r in rows:
        country = r["country"]
        current = Decimal(str(BENCHMARKS[country]["renewable_share"]))
        if ISO[country] != r["iso3"] or percent(r["legacy_pct"]) != current:
            raise ValueError(f"{country}: benchmark snapshot changed")
        available = {y: percent(r[f"wdi_{y}"]) for y in YEARS if r[f"wdi_{y}"]}
        if not available or str(max(available)) != r["wdi_last_year"] or (
            available[max(available)] != percent(r["wdi_last_pct"])
        ):
            raise ValueError(f"{country}: inconsistent World Bank year or value")
        for field in ("irena_2021", "irena_2024"):
            percent(r[field])
    return rows


def scores(inputs, preset):
    from app.main import REGIONAL_FACTORS, _esg_components
    from app.services.evaluation_provenance import project_duration_factor

    name, _, budget, co2, social, months = preset
    records = []
    for row in inputs:
        country = row["country"]
        rf = REGIONAL_FACTORS[COUNTRIES[country]["region"]]
        benchmark = BENCHMARKS[country]

        def at(share):
            cb = {**benchmark, "renewable_share": float(share)}
            env, soc, eco = _esg_components(budget, co2, social, cb, rf)
            total = round((env * 0.4 + soc * 0.3 + eco * 0.3) * project_duration_factor(months) * 100, 2)
            return min(total, 100.0), env

        old, before = at(row["legacy_pct"])
        new, after = at(row["irena_2024"])
        # Compare sources at 2021 only where there is an actual 2021 WDI reading.
        wb = at(round(Decimal(row["wdi_last_pct"]), 1))[0]
        same_year = row["wdi_last_year"] == "2021"
        ir = at(row["irena_2021"])[0]
        records.append({
            "preset": name, "iso3": row["iso3"], "country": country,
            "legacy_score": old, "wdi_latest_score": wb, "irena_2021_score": ir,
            "irena_2024_score": new, "delta": round(new - old, 2),
            "legacy_to_wdi_2021": round(wb - old, 2) if same_year else None,
            "wdi_to_irena_2021": round(ir - wb, 2) if same_year else None,
            "irena_2021_to_2024": round(new - ir, 2),
            "environment_before": round(before * 100, 1), "environment_after": round(after * 100, 1),
            "env_70_crossed": int((before >= .7) != (after >= .7)),
            "score_75_crossed": int((old >= 75) != (new >= 75)),
        })
    # Equal displayed scores share the same rank.
    for r in records:
        for key, label in (("legacy_score", "rank_before"), ("irena_2024_score", "rank_after")):
            r[label] = 1 + sum(other[key] > r[key] for other in records)
    return records


if __name__ == "__main__":
    rows = read_inputs(Path(sys.argv[1]))
    # The formula currently lives in app.main. Isolate its import from any live services.
    import os
    with TemporaryDirectory() as work:
        os.environ.update(SORA_OFFLINE="1", SORA_ENV="test", RUN_SCHEDULER="false",
                          SORA_RUNTIME_DIR=work, DATABASE_URL="sqlite://",
                          REDIS_URL=f"unix://{work}/offline.sock")
        data = [item for p in PRESETS for item in scores(rows, p)]
    # App startup may write logs to stdout. Never mix them into the data file.
    with Path(sys.argv[2]).open("x", encoding="utf-8", newline="") as output:
        out = csv.DictWriter(output, fieldnames=data[0].keys(), lineterminator="\n")
        out.writeheader()
        out.writerows(data)
