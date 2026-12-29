"""Reproduce the 27-country electricity comparison from three local public downloads.

See docs/PROJECT_ELECTRICITY_AUDIT_2026_12_29.md for URLs, attribution and scope.
No network, database or benchmark writes. This script emits a CSV on stdout.
"""
import csv
import hashlib
import json
import sys
from decimal import Decimal, InvalidOperation
from pathlib import Path

from app.countries import COUNTRIES
from app.country_benchmarks import BENCHMARKS

# Explicit joins, especially USA/United States, UK/United Kingdom and Russian Fed.
ISO = {
    "Afghanistan": "AFG",
    "Albania": "ALB",
    "Algeria": "DZA",
    "Argentina": "ARG",
    "Australia": "AUS",
    "Austria": "AUT",
    "Sweden": "SWE",
    "Norway": "NOR",
    "Denmark": "DNK",
    "Finland": "FIN",
    "Netherlands": "NLD",
    "Switzerland": "CHE",
    "Brazil": "BRA",
    "Canada": "CAN",
    "China": "CHN",
    "France": "FRA",
    "Germany": "DEU",
    "India": "IND",
    "Italy": "ITA",
    "Japan": "JPN",
    "Mexico": "MEX",
    "Nigeria": "NGA",
    "Russia": "RUS",
    "South Africa": "ZAF",
    "Spain": "ESP",
    "United Kingdom": "GBR",
    "United States": "USA",
}
IRENA_NAMES = {"Russia": "Russian Fed", "United Kingdom": "UK", "United States": "USA"}
SHA256 = {
    "wdi.json": "525e31af3a0c8dc65e8f7deb2fe44df5b9d3c59c8bfad3146b6eb98caaca17bb",
    "irena.pdf": "9950b6c350f583b6523c8c66b23870c1b0421e82eb53b741e2cf03acad691ac3",
    "ember.csv": "130295933e12e7918c64a998b71aef07e7c139d470b1c0f520a937a1767b3f81",
}
YEARS = range(2011, 2022)


def percent(value):
    try:
        x = Decimal(str(value))
    except InvalidOperation as error:
        raise ValueError("Invalid percentage") from error
    if not x.is_finite() or not 0 <= x <= 100:
        raise ValueError(f"Outside the percentage scale: {value}")
    return x


def add(data, key, value):
    if key in data:
        raise ValueError(f"Duplicate observation: {key}")
    data[key] = value


def world_bank(path):
    meta, rows = json.loads(path.read_text(encoding="utf-8"), parse_float=Decimal)
    if meta["pages"] != 1 or meta["total"] != len(rows) or meta["sourceid"] != "2":
        raise ValueError("Incomplete WDI response")
    points = {}
    for row in rows:
        if row["indicator"]["id"] != "EG.ELC.RNEW.ZS":
            raise ValueError("Not renewable electricity")
        code, year = row["countryiso3code"], int(row["date"])
        if code in ISO.values() and year >= YEARS.start:
            value = row["value"]
            if value is not None and year > YEARS[-1]:
                raise ValueError("Newer WDI series, review the comparison window")
            add(points, (code, year), None if value is None else percent(value))
    return points


def irena(path):
    from pypdf import PdfReader

    names = {IRENA_NAMES.get(name, name): iso for name, iso in ISO.items()}
    pdf = PdfReader(path)
    points = {}
    for page in range(103, 107):
        lines = pdf.pages[page + 12].extract_text().splitlines()
        if (lines[0] != "Renewable energy share of electricity production"
                or lines[3] != "PROD (%GWh) 2016 2017 2018 2019 2020 2021 2022 2023 2024"
                or lines[-1] != str(page)):
            raise ValueError("Unexpected table, page or period")
        for line in lines[4:-1]:
            fields = line.rsplit(maxsplit=9)
            if fields and fields[0] in names:
                if len(fields) != 10:
                    raise ValueError("Missing IRENA year")
                values = list(map(percent, fields[1:]))
                add(points, names[fields[0]], (page, values[-4], values[-1]))
    return points


def ember(path):
    # Keep an out-of-range value for diagnostics only. Never feed Ember into the formula.
    points = {}
    with path.open(encoding="utf-8-sig", newline="") as src:
        for row in csv.DictReader(src):
            iso, year = row["ISO 3 code"], int(row["Year"])
            if iso not in ISO.values() or year not in (2024, 2025) or row["Electricity source"] != "Renewables":
                continue
            if row["Area type"] != "Country or economy" or row["Is aggregated source"] != "True":
                raise ValueError("Unexpected aggregation")
            share = Decimal(row["Share of generation (%)"])
            if not share.is_finite():
                raise ValueError("Missing or non-finite share")
            add(points, (iso, year), share)
    return points


def extract(folder):
    for name, digest in SHA256.items():
        if hashlib.sha256((folder / name).read_bytes()).hexdigest() != digest:
            raise ValueError(f"Release differs from the reviewed snapshot: {name}")
    if set(COUNTRIES) != set(ISO) or len(set(ISO.values())) != len(ISO):
        raise ValueError("Review the project country mapping")
    wb = world_bank(folder / "wdi.json")
    ir = irena(folder / "irena.pdf")
    em = ember(folder / "ember.csv")
    for name, code in sorted(ISO.items()):
        old = percent(BENCHMARKS[name]["renewable_share"])
        years = {y: wb[code, y] for y in YEARS}
        # A match at one displayed decimal is compatible, not proof of origin.
        matches = [str(y) for y, v in years.items() if v is not None and round(v, 1) == old]
        latest = max(y for y, v in years.items() if v is not None)
        page, baseline, candidate = ir[code]
        other = em[code, 2024]
        yield {
            "country": name, "iso3": code, "legacy_pct": old, "compatible_years": "|".join(matches),
            "wdi_last_year": latest, "wdi_last_pct": years[latest],
            "irena_page": page, "irena_2021": baseline, "irena_2024": candidate,
            "ember_2024": other, "ember_2024_valid": int(0 <= other <= 100),
            "ember_2025": em.get((code, 2025)),
            **{f"wdi_{y}": v for y, v in years.items()},
        }


if __name__ == "__main__":
    result = list(extract(Path(sys.argv[1])))
    out = csv.DictWriter(sys.stdout, fieldnames=result[0].keys(), lineterminator="\n")
    out.writeheader()
    out.writerows(result)
