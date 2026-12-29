"""Decision evidence derived from two saved records without running another calculation."""

from collections import Counter
from math import isfinite

from app.schemas import ComparisonEvidence, ComparisonInput, ComparisonScore
from app.services.evaluation_provenance import (
    MACRO_INPUT_UNITS, display_input_value, format_project_number, is_macro_v1, is_project_v1,
)

_PROJECT_INPUTS = {
    "budget": ("Budget", "USD"),
    "co2_reduction": ("CO₂ reduction", "tCO2e/year"),
    "social_impact": ("Social impact", "score 0-10"),
    "duration_months": ("Duration", "months"),
}
_INPUT_LABELS = {
    **{key: label for key, (label, _) in _PROJECT_INPUTS.items()},
    "country": "Country",
    "category": "Category",
    "co2_per_capita": "CO₂ per capita",
    "renewable_share": "Renewable share",
    "gdp_per_capita": "GDP per capita",
    "forest_area": "Forest area",
    "hdi": "Human development index",
    "industrial_share": "Industrial share",
    "energy_intensity": "Energy intensity",
    "political_stability": "Political stability",
    "rule_of_law": "Rule of law",
}
_SCORES = (
    ("total_score", "Total ESG index"),
    ("environment_score", "Environment"),
    ("social_score", "Social"),
    ("economic_score", "Economic"),
)


def _number(value):
    return type(value) in (int, float) and isfinite(value)


def _recorded_items(row, key):
    items = (row.calculation_provenance or {}).get(key)
    return [item for item in items if isinstance(item, dict)] if isinstance(items, list) else []


def _inputs(row):
    items = _recorded_items(row, "inputs")
    repeated = repeated_names(items)
    values = {}
    for key, (_, unit) in _PROJECT_INPUTS.items():
        value = getattr(row, key)
        if key not in repeated and _number(value):
            values[key] = (value, unit)
    for item in items:
        name, value = item.get("name"), item.get("value")
        if not isinstance(name, str) or not name.strip() or name.strip() in repeated:
            continue
        if _number(value) or isinstance(value, str) and value.strip():
            values[name.strip()] = (display_input_value(row.calculation_provenance, item), item.get("unit") or "")
    return values, repeated


def _method_key(row):
    snapshot = row.calculation_provenance or {}
    method = snapshot.get("methodology")
    # JSON true compares equal to 1 in Python but is not a snapshot version.
    version = snapshot.get("schema_version")
    if type(version) is not int or version != 1 or not isinstance(method, dict):
        return None
    weights = method.get("weights")
    if (not all(isinstance(method.get(key), str) and method[key].strip() for key in ("id", "calculation_kind"))
            or not isinstance(weights, dict)
            or not all(_number(weights.get(name)) for name in ("environment", "social", "economic"))
            or not all(_number(weight) for weight in weights.values())):
        return None
    return method["id"], method["calculation_kind"], weights


def _method_review_points(original, variant):
    # _method_key accepts only complete recorded methods. Never fill gaps
    # with current weights or misread a missing component as zero.
    if original is None or variant is None or original == variant:
        return []
    old_id, old_kind, old_weights = original
    new_id, new_kind, new_weights = variant
    points = []
    if old_kind != new_kind:
        points.append("The recorded calculation types differ.")
    elif old_id != new_id:
        points.append("The recorded methodology identifiers differ.")
    for key in ("environment", "social", "economic"):
        before, after = old_weights[key], new_weights[key]
        if before != after:
            points.append(f"{key.title()} weight changed from {before} to {after}.")
    if not points:
        points.append("Additional recorded methodology weights differ.")
    return points


def _input_text(entry):
    if entry is None:
        return "Not recorded"
    value, unit = entry
    text = f"{int(value):,}" if _number(value) and float(value).is_integer() else (
        f"{value:,}" if _number(value) else str(value)
    )
    return f"{text} {unit}" if unit else text


def _valid_score(value):
    # Check the stored value before rounding, even for near-boundary errors.
    return type(value) in (int, float) and 0 <= value <= 100


def score_text(value, *, fixed=False):
    if value is None:
        return "Not recorded"
    if not _valid_score(value):
        return "Invalid score"
    return f"{value:.2f}" if fixed else str(value)


def _difference(before, after, comparable):
    if not comparable or not (_valid_score(before) and _valid_score(after)):
        return None
    change = after - before
    return "0.00" if abs(change) < 0.005 else f"{change:+.2f}"



_DEFAULT = "SORA.Earth methodology default"


def _input_label(name):
    return _INPUT_LABELS.get(name, name.replace("_", " "))


def repeated_names(items):
    # Submitted and effective values can share a name across lists. Within
    # one list, the snapshot does not say which occurrence takes precedence.
    names = Counter(item["name"].strip() for item in items if isinstance(item.get("name"), str))
    return {name for name, count in names.items() if name and count > 1}


def _reference_values(items, excluded):
    return {item["name"].strip(): item for item in items
            if isinstance(item.get("name"), str) and item["name"].strip()
            and item["name"].strip() not in excluded
            and item.get("source") not in ("request", "SORA.Earth methodology", _DEFAULT)}


_REFERENCE_FIELDS = (
    ("series", "Series"), ("period", "Period"), ("source", "Source"),
    ("value", "Value"), ("unit", "Unit"), ("retrieved_at", "Retrieved"),
)


def _reference_text(value):
    # A recorded zero is valid. Normalize year strings and numeric years alike.
    if _number(value):
        return str(int(value)) if isinstance(value, float) and value.is_integer() else str(value)
    if isinstance(value, str) and value.strip():
        return value.strip()
    return "Not recorded"


def _benchmark_country(row):
    # The requested country and the geography used for scoring can differ.
    location = (row.calculation_provenance or {}).get("location")
    country = location.get("benchmark_country") if isinstance(location, dict) else None
    return country.strip() if isinstance(country, str) else None


def _reference_value_text(item):
    value = _reference_text(item.get("value"))
    unit = item.get("unit")
    if value != "Not recorded" and isinstance(unit, str) and unit.strip():
        return f"{value} {unit.strip()}"
    return value


def _project_multipliers(items, excluded):
    # Only the three component multipliers and the duration factor enter
    # project v1. Older snapshots also carry an unused renewable_bonus.
    result = {}
    for item in items:
        name = item.get("name")
        if (not isinstance(name, str) or name.strip() in excluded
                or item.get("source") != "SORA.Earth methodology" or item.get("status") != "known"):
            continue
        value = item.get("value")
        if name.strip() == "duration_factor" and item.get("unit") == "multiplier":
            result["Duration"] = value
        elif name.strip() == "regional_factors" and isinstance(value, dict) and item.get("unit") is None:
            result["Regional environment"] = value.get("env_mult")
            result["Regional social"] = value.get("soc_mult")
            result["Regional economic"] = value.get("eco_mult")
    return result


def _macro_default_changes(left, right, excluded):
    def recorded(items):
        result = {}
        for item in items:
            name = item.get("name")
            if not isinstance(name, str):
                continue
            name = name.strip()
            if (name not in MACRO_INPUT_UNITS or name in excluded
                    or item.get("unit") != MACRO_INPUT_UNITS[name]
                    or item.get("status") != "known" or not _number(item.get("value"))
                    or item.get("source") not in ("request", _DEFAULT)):
                continue
            result[name] = item
        return result

    def applied(item):
        source = "default" if item["source"] == _DEFAULT else "submitted"
        return f"{_reference_value_text(item)} ({source})"

    before, after = recorded(left), recorded(right)
    for name in before:
        if name not in after:
            continue
        a, b = before[name], after[name]
        if _DEFAULT in (a["source"], b["source"]) and (a["source"], a["value"]) != (b["source"], b["value"]):
            yield f"{_input_label(name)} used {applied(a)} then {applied(b)}."


def _reference_evidence(original, variant, *, same_method):
    points = []
    changes = []
    first, second = _benchmark_country(original), _benchmark_country(variant)
    if first and second and first != second:
        changes.append(ComparisonInput(label="Benchmark country", original=first, variant=second))
    if first == second == "Global Average":
        points.append("Both assessments use the Global Average benchmark.")
    elif first == "Global Average":
        points.append("Original uses the Global Average benchmark.")
    elif second == "Global Average":
        points.append("Variant uses the Global Average benchmark.")
    if bool(first) != bool(second):
        # The submitted country cannot establish the benchmark used in an older run.
        missing_side = "variant" if first else "original"
        points.append(f"Benchmark country not recorded for the {missing_side}.")

    left, right = (_recorded_items(row, "calculation_values") for row in (original, variant))
    warnings = []
    missing_sources = {}
    excluded = set()
    for label, items in (("Original", left), ("Variant", right)):
        repeated = repeated_names(items)
        if repeated:
            excluded.update(repeated)
            indicators = ", ".join(_input_label(name) for name in sorted(repeated))
            warnings.append(f"{label} has repeated calculation entries for {indicators}. Check the source.")
        if not items:
            points.append(f"{label}: calculation inputs and reference sources are unavailable.")
            continue
        applied, missing = [], []
        for item in items:
            name = item.get("name")
            if not isinstance(name, str) or not name.strip() or name.strip() in repeated:
                continue
            if item.get("source") == _DEFAULT:
                value = item.get("value")
                if _number(value) or isinstance(value, str) and value.strip():
                    applied.append(f"{_input_label(name)} {_input_text((value, item.get('unit') or ''))}")
            if item.get("value") is None or item.get("status") == "unknown" or not item.get("source"):
                missing.append(_input_label(name))
        if applied:
            points.append(f"{label}: verify defaults for " + ", ".join(applied) + ".")
        if missing:
            missing_sources.setdefault(tuple(missing), []).append(label)
    # The brief has three lines. Keep defaults first and avoid spending two
    # lines on the same missing fields at the expense of a changed multiplier.
    for fields, sides in missing_sources.items():
        subject = "Both assessments" if len(sides) == 2 else sides[0]
        points.append(f"{subject}: check missing values or sources for " + ", ".join(fields) + ".")

    # Exclude an ambiguous indicator on both sides. Otherwise the unique
    # counterpart would be misreported as a one-sided reference.
    a, b = _reference_values(left, excluded), _reference_values(right, excluded)
    # Only a partial overlap of recorded inputs supports this warning.
    # A missing snapshot says nothing about which references were used.
    if left and right:
        for side, recorded, other in (("original", a, b), ("variant", b, a)):
            unique = [_input_label(name) for name, item in recorded.items()
                      if name.strip() and name not in other
                      and isinstance(item.get("source"), str) and item["source"].strip()]
            if unique:
                points.append(f"Reference recorded only for the {side}: " + ", ".join(unique) + ".")
    different = []
    # Only compare the same reference on both sides. A legacy record without
    # a snapshot cannot establish a change relative to today's catalogue.
    for name in a:
        if name not in b:
            continue
        label = _input_label(name)
        for key, field in _REFERENCE_FIELDS:
            before, after = _reference_text(a[name].get(key)), _reference_text(b[name].get(key))
            if before != after:
                if key == "value":
                    before, after = _reference_value_text(a[name]), _reference_value_text(b[name])
                changes.append(ComparisonInput(label=f"{label} · {field}", original=before, variant=after))
                if label not in different:
                    different.append(label)
    if different:
        # Keep the summary for older clients that only display review points.
        points.append("Check differing reference values or sources for " + ", ".join(different) + ".")
    if same_method and is_macro_v1(original.calculation_provenance):
        # Put the applied pair before the long list of defaults in the brief.
        points[:0] = _macro_default_changes(left, right, excluded)
    if same_method and is_project_v1(original.calculation_provenance):
        before = _project_multipliers(left, excluded)
        after = _project_multipliers(right, excluded)
        for label in ("Duration", "Regional environment", "Regional social", "Regional economic"):
            old, new = before.get(label), after.get(label)
            if _number(old) and _number(new) and old != new:
                points.append(f"{label} multiplier changed from {_reference_text(old)} to {_reference_text(new)}.")
    return changes, points, warnings


def _project_input_notice(original, variant, left, right, excluded):
    """Describe reported effects only if both records support the comparison."""
    def value(row, inputs, key):
        raw, unit = inputs.get(key, (None, None))
        stored = getattr(row, key, None)
        if (key in excluded or unit != _PROJECT_INPUTS[key][1] or not _number(raw)
                or raw < 0 or not _number(stored) or raw != stored):
            return None
        return raw

    a = value(original, left, "co2_reduction")
    b = value(variant, right, "co2_reduction")
    if a is None or b is None:
        return None
    if a != b and max(a, b) > 500:
        limit = "The formula caps CO2 reduction at 500 tCO2e/year. "
        if min(a, b) >= 500:
            return limit + "Both inputs count as 500."
        original_used = format_project_number(min(a, 500))
        variant_used = format_project_number(min(b, 500))
        return limit + f"Original counts as {original_used}, variant as {variant_used}."
    first = value(original, left, "budget")
    second = value(variant, right, "budget")
    if a == b and first is not None and second is not None and first != second:
        amount = _input_text(left["co2_reduction"])
        return f"Budget changed. Both projects report {amount} of CO2 reduction."
    return None


def comparison_evidence(original, variant) -> ComparisonEvidence:
    a_method, b_method = _method_key(original), _method_key(variant)
    same_method = a_method is not None and a_method == b_method
    left, left_repeated = _inputs(original)
    right, right_repeated = _inputs(variant)
    excluded = left_repeated | right_repeated
    input_checks = []
    for side, repeated in (("Original", left_repeated), ("Variant", right_repeated)):
        if repeated:
            labels = ", ".join(_input_label(name) for name in sorted(repeated))
            input_checks.append(f"{side} has repeated inputs for {labels}. These inputs were excluded.")
    changes = [
        ComparisonInput(label=_input_label(name), original=_input_text(left.get(name)),
                        variant=_input_text(right.get(name)))
        for name in dict.fromkeys((*left, *right)) if name not in excluded and left.get(name) != right.get(name)
    ]
    scores = []
    for key, label in _SCORES:
        a, b = getattr(original, key), getattr(variant, key)
        scores.append(ComparisonScore(
            label=label, original=score_text(a, fixed=True), variant=score_text(b, fixed=True),
            change=_difference(a, b, same_method),
        ))
    reference_changes, review_points, warnings = _reference_evidence(
        original, variant,
        same_method=same_method,
    )
    if same_method and is_project_v1(original.calculation_provenance):
        notice = _project_input_notice(original, variant, left, right, excluded)
        if notice:
            review_points.append(notice)
    # The one-page brief shows only the first three checks. Name both affected
    # sides and any ambiguous evidence before method or reference differences.
    risk_checks = [
        f"Review the {side}. Stored risk and recommendation disagree."
        for side, row in (("original", original), ("variant", variant))
        if getattr(row, "risk_advice_conflict", False) is True
    ]
    return ComparisonEvidence(
        method_status="matching" if same_method else "unavailable" if not (a_method and b_method) else "different",
        scores=scores, changes=changes, excluded_inputs=sorted(excluded), reference_changes=reference_changes,
        review_points=risk_checks + input_checks + warnings + _method_review_points(a_method, b_method) + review_points,
    )
