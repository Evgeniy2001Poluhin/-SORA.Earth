"""Smart template-based Co-Pilot explanations with scenario matrix."""
import math
from typing import Dict, List, Any, Optional

# Scenario matrix: probability levels
PROBABILITY_LEVELS = {
    "LOW": (0.0, 0.30),
    "MODERATE": (0.30, 0.60),
    "HIGH": (0.60, 1.0),
}


def get_probability_level(probability: float) -> str:
    """Classify probability into LOW/MODERATE/HIGH."""
    if probability < 0.30:
        return "LOW"
    elif probability < 0.60:
        return "MODERATE"
    else:
        return "HIGH"


# A scenario level describes the supplied assumption. The evidence to
# request depends on the factor and stays the same when the slider moves.
_REVIEW = {
    "budget": (
        "Check the budget breakdown against dated supplier quotes and the scope of work.",
        "Which costs are estimates? How would an overrun change the scope?",
    ),
    "duration_months": (
        "Check the delivery schedule against permits, dependencies and milestone dates.",
        "Which milestones depend on external approvals?",
    ),
    "co2_reduction": (
        "Verify the emissions baseline, measurement period and annual reduction method.",
        "Do the baseline and project cover the same activities and period?",
    ),
    "social_impact": (
        "Check the scoring rubric, the affected population and the evidence for the social score.",
        "Which groups and outcomes were measured, and when?",
    ),
    "efficiency_score": (
        "Recalculate annual emissions reduction per USD 1,000 using comparable cost data.",
        "Are the currency, reference period and cost boundaries comparable?",
    ),
    "country_gdp_per_capita": (
        "Verify the source, reference year and currency used for GDP per capita.",
        "Do the figures use comparable prices and the correct geographic area?",
    ),
    "default": (
        "Check the sources and dates of the project inputs before comparing scenarios.",
        "Which assumptions can be checked against observed project results?",
    ),
}


def get_top_negative_factor(shap_values: Optional[List[Dict[str, Any]]]) -> str:
    """Identify the top negative SHAP factor."""
    if not shap_values:
        return "default"

    negative = [
        sv for sv in shap_values
        if float(sv.get("shap_value", 0)) < 0
    ]

    if not negative:
        return "default"

    # Sort by absolute SHAP value (most negative first)
    negative_sorted = sorted(
        negative,
        key=lambda x: abs(float(x.get("shap_value", 0))),
        reverse=True
    )

    top_feature = negative_sorted[0].get("feature", "default")

    # Map to known factor categories
    factor_map = {
        "budget": "budget",
        "duration_months": "duration_months",
        "co2_reduction": "co2_reduction",
        "social_impact": "social_impact",
        "efficiency_score": "efficiency_score",
        "country_gdp_per_capita": "country_gdp_per_capita",
        "budget_per_month": "budget",
        "co2_per_dollar": "efficiency_score",
        "budget_efficiency": "efficiency_score",
        "impact_ratio": "efficiency_score",
    }

    return factor_map.get(top_feature, "default")


def _value(features, key, unit):
    value = features.get(key)
    if type(value) not in (int, float) or not math.isfinite(value):
        return "not provided"
    return f"{value:,} {unit}".rstrip()


def generate_smart_explanation(
    probability: float,
    features: Dict[str, Any],
    shap_values: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """Describe scenario inputs separately from experimental model effects."""
    level = get_probability_level(probability)
    factor = get_top_negative_factor(shap_values)
    recommendation, question = _REVIEW[factor]
    facts = [
        "budget " + _value(features, "budget", "USD"),
        "duration " + _value(features, "duration_months", "months"),
        "annual CO2 reduction " + _value(features, "co2_reduction", "t/yr"),
        "social score " + _value(features, "social_impact", "out of 10"),
    ]
    if factor == "country_gdp_per_capita":
        facts.append("GDP per capita " + _value(features, "country_gdp_per_capita", "USD"))
    return {
        "executive_summary": (
            f"Scenario assumption of {probability * 100:g}% supplied by the user. "
            "Actual project success remains unverified. "
            "Reported inputs include " + ", ".join(facts) + "."
        ),
        "recommendation": recommendation,
        "risks": [
            question,
            "Has an independent source confirmed a comparable project outcome?",
        ],
        "scenario": {
            "probability_level": level,
            "top_negative_factor": factor,
            "template_key": f"{level}_{factor}",
        },
    }
