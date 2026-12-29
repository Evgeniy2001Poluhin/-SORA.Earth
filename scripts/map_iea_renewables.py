"""One reviewed extract of SDG 7.2.1 from the IEA Energy Statistics Data Browser.

The digest binds the country selectors, order and exact decimal strings read
from 33 chart CSVs. A newer release needs its own review. No HTTP at build time.
"""
import csv
import hashlib
import io
from pathlib import Path

import snapshot_map_sources as snap

SERIES = "SDG72"
EXTRACT_SHA256 = "0ee5b0dd8b0164b9c38b52832d98e1fb4805fa0b7b5593fb35d7c51efac56975"
BROWSER = "https://www.iea.org/data-and-statistics/data-tools/energy-statistics-data-browser"
LICENCE = "https://www.iea.org/terms/creative-commons-cc-licenses"
NOTICE = (
    "This is a work derived by SORA.Earth from IEA material and SORA.Earth is solely "
    "liable and responsible for this derived work. The derived work is not endorsed "
    "by the IEA or its Member countries in any manner."
)


def load(path, snapshot_date):
    if snapshot_date != "2026-12-29":
        raise snap.SnapshotError("IEA SDG72: different snapshot date")
    try:
        body = Path(path).read_bytes()
    except OSError as exc:
        raise snap.SnapshotError("IEA SDG72: cannot read extract") from exc
    if hashlib.sha256(body).hexdigest() != EXTRACT_SHA256:
        raise snap.SnapshotError("IEA SDG72: unreviewed extract")
    observations = {}
    for iso, selector, percent in csv.reader(io.StringIO(body.decode("ascii"))):
        chart = f"{BROWSER}?country={selector}&fuel=Sustainable%20Development%20Goals&indicator={SERIES}"
        observations[iso] = {"2023": {
            "unit": "% (of total final energy consumption)",
            "value": float(percent),
            "source": "IEA 2026, Energy Statistics Data Browser (SDG 7.2.1)",
            "release": "28 Sep 2026 · CC BY 4.0",
            "fetched_at": snapshot_date,
            "attribution": {"url": chart, "licence_url": LICENCE, "notice": NOTICE},
        }}
    if tuple(observations) != snap.MAP_ISO3:
        raise snap.SnapshotError("IEA SDG72: country list changed")
    return observations, {
        "sha256": EXTRACT_SHA256, "series": SERIES, "year": 2023,
        "extracted_utc": snapshot_date, "browser_updated": "2026-09-28",
        "url": BROWSER, "licence": "CC BY 4.0", "licence_url": LICENCE,
    }
