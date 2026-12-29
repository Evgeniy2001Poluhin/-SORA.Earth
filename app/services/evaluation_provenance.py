"""Versioned, user-facing provenance for a saved ESG evaluation.

The snapshot is assembled from values already captured by the calculation.
It must never look up a benchmark or a model again: doing that at save or read
time would describe the current system rather than the calculation that ran.
"""
import json
from copy import deepcopy


SCHEMA_VERSION = 1
CO2_PER_PERSON_YEAR_UNIT = "tCO2e/person/year"

MACRO_INPUT_UNITS = {
    "co2_per_capita": CO2_PER_PERSON_YEAR_UNIT, "renewable_share": "%",
    "gdp_per_capita": "current USD/person", "forest_area": "%",
    "industrial_share": "%", "energy_intensity": "index",
    "political_stability": "estimate", "rule_of_law": "estimate",
}

PROJECT_INPUT_UNITS = {
    "budget": "USD",
    "co2_reduction": "tCO2e/year",
    "social_impact": "score 0-10",
    "duration_months": "months",
    "category": None,
    "country": None,
}


def is_project_v1(snapshot):
    """Recognize only the archived schema and formula we can interpret."""
    method = snapshot.get("methodology")
    version = snapshot.get("schema_version")
    return (type(version) is int and version == 1 and isinstance(method, dict)
            and method.get("id") == "sora-esg-project-v1"
            and method.get("calculation_kind") == "project_formula_with_experimental_model")


def is_macro_v1(snapshot):
    method = snapshot.get("methodology")
    version = snapshot.get("schema_version")
    return (type(version) is int and version == 1 and isinstance(method, dict)
            and method.get("id") == "sora-esg-macro-v1"
            and method.get("calculation_kind") == "macro_formula")


def format_project_number(number):
    # Group thousands without discarding fractional dollars or small reductions.
    return f"{number:,}".removesuffix(".0")


def display_input_value(snapshot, item):
    # Macro v1 interprets numeric zero and the nonempty string "0" differently.
    value = item.get("value")
    name = item.get("name")
    if (isinstance(value, str) and value.strip() and isinstance(name, str)
            and name.strip() in MACRO_INPUT_UNITS and is_macro_v1(snapshot)):
        return json.dumps(value, ensure_ascii=False)
    return value


def _input(name, value):
    return {"name": name, "value": value, "unit": PROJECT_INPUT_UNITS[name]}


def build_snapshot(*, project, region_name, model_identity, calculation, response_context=None):
    """Return JSON-safe provenance without consulting mutable global state."""
    model_identity = str(model_identity or "unknown")
    if calculation["calculation_kind"] == "macro_formula":
        model = {
            "status": "not_applicable",
            "identity": None,
            "role": "success_probability is produced by the macro formula",
        }
    elif model_identity == "unknown":
        model = {
            "status": "unknown",
            "identity": None,
            "role": "experimental success probability",
        }
    else:
        model = {
            "status": "confirmed",
            "identity": model_identity,
            "role": "experimental success probability",
        }

    snapshot = {
        "schema_version": SCHEMA_VERSION,
        "methodology": {
            "id": calculation["methodology_id"],
            "calculation_kind": calculation["calculation_kind"],
            "weights": deepcopy(calculation["weights"]),
        },
        "location": {
            "country": getattr(project, "region", None),
            "region": region_name,
            "benchmark_country": calculation.get("benchmark_country"),
        },
        "inputs": [
            _input("budget", project.budget),
            _input("co2_reduction", project.co2_reduction),
            _input("social_impact", project.social_impact),
            _input("duration_months", project.duration_months),
            _input("category", getattr(project, "category", None)),
            _input("country", getattr(project, "region", None)),
        ],
        "calculation_values": deepcopy(calculation["calculation_values"]),
        "model": model,
    }
    snapshot["inputs"].extend(deepcopy(calculation.get("inputs", [])))
    if response_context is not None:
        # This data was returned beside the score but did not enter the score.
        # Keeping the distinction explicit prevents a specialist from treating
        # a live API value as evidence for a formula that used a static value.
        snapshot["response_context"] = {
            "used_in_score": False,
            "values": deepcopy(response_context),
        }
    return snapshot


def project_duration_factor(months):
    """Duration rule for sora-esg-project-v1."""
    return 0.9 if months > 48 else (0.95 if months > 36 else 1.0)


def project_points(weights, factor, components, total, *, months):
    """Approximate index points from the rounded v1 components, never a new score."""
    if weights != {"environment": 0.4, "social": 0.3, "economic": 0.3}:
        return None
    from app.schemas import PROJECT_DURATION_MAX
    if (type(months) not in (int, float) or not 1 <= months <= PROJECT_DURATION_MAX
            or int(months) != months or type(factor) not in (int, float)
            or factor != project_duration_factor(months)):
        return None
    if type(total) not in (int, float) or not 0 <= total <= 100 or round(total, 2) != total:
        return None
    if len(components) != 3 or any(type(v) not in (int, float) or not 0 <= v <= 100
                                   for v in components):
        return None
    if any(v != round(v, 1) for v in components):
        return None
    values = [round(v * 10) * round(weights[key] * 100) * round(factor * 100)
              for v, key in zip(components, ("environment", "social", "economic"))]
    # Rounding the components costs at most 0.05 before duration adjustment.
    if abs(sum(values) / 100000 - total) > 0.05 * factor + 0.005000001:
        return None
    # Round half up in integer units, matching the browser.
    return tuple(f"{((v + 500) // 1000) / 100:.2f}" for v in values)


def points_caption(points):
    env, social, economic = points
    return (f"Approximate points after duration adjustment — Environment {env}, "
            f"Social {social}, Economic {economic}. Rounding can affect the sum. "
            "The economic component measures budget scale. Check cost effectiveness separately.")

PROJECT_REFERENCES = {
    "co2_per_capita": "CO2 per person",
    "renewable_share": "Renewable electricity",
    "hdi": "Human Development Index",
    "gdp_per_capita": "GDP per person",
}


def project_reference_notes(country, values):
    """Explain only the benchmark metadata recorded for this calculation."""
    if country == "Global Average":
        yield "Global Average fallback. Country source labels cannot verify these global values."
    electricity = [item for item in values if item.get("name") == "renewable_share"
                   and item.get("unit") == "% electricity output"]
    if electricity:
        yield "This score uses electricity output. The country map uses total final energy consumption."
        if any(item.get("period") == "2011-2021" and item.get("series") == "EG.ELC.RNEW.ZS"
               for item in electricity):
            yield "2011-2021 is a comparison window only (country year unspecified). The original source of this value is unverified."
