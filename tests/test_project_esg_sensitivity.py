"""Sensitivity guardrails for the current project ESG formula.

The reference below deliberately spells out the published formula separately
from app.main, so a formula drift cannot make both expected and actual values
move together.
"""
import math

import pytest

from app.country_benchmarks import BENCHMARKS
from app.main import _project_scores, calculate_esg_score
from app.schemas import ProjectInput


GERMANY = BENCHMARKS["Germany"]
EUROPE = {"env_mult": 1.1, "soc_mult": 1.05, "eco_mult": 1.0}


def reference_components(budget, co2, social):
    """Independent transcription of the current formula, in 0..1 units."""
    co2_norm = min(co2 / 500.0, 1.0)
    country_env = max(
        0.0,
        min(1.0, (GERMANY["renewable_share"] / 100) * 0.6
            + max(0, 15 - GERMANY["co2_per_capita"]) / 15 * 0.4),
    )
    env = min((0.55 * co2_norm + 0.45 * country_env) * EUROPE["env_mult"], 1.0)
    soc = min(social / 10 * max(0.4, min(1.0, GERMANY["hdi"]))
              * EUROPE["soc_mult"], 1.0)
    pivot = max(20_000.0, min(GERMANY["gdp_per_capita"], 80_000.0))
    sigmoid = 1 / (1 + math.exp(-2.5 * (budget / pivot - 2)))
    gdp_bonus = 0.10 * math.tanh((GERMANY["gdp_per_capita"] - 20_000) / 30_000)
    eco = max(0.0, min(0.85, sigmoid * 0.9 + gdp_bonus))
    return env, soc, eco


def project(budget=150_000, co2=150, months=24):
    return ProjectInput(
        budget=budget, co2_reduction=co2, social_impact=7,
        duration_months=months, country="Germany",
    )


def expected_total(components, months):
    factor = 0.9 if months > 48 else (0.95 if months > 36 else 1.0)
    return round(min(sum(x * w for x, w in zip(components, (0.4, 0.3, 0.3)))
                     * factor * 100, 100.0), 2)


@pytest.mark.parametrize("budget,co2,months", [
    (50_000, 150, 24), (150_000, 150, 24),
    (150_000, 500, 24), (150_000, 1_000, 24),
    (150_000, 150, 36), (150_000, 150, 37),
    (150_000, 150, 48), (150_000, 150, 49),
])
def test_implementation_matches_independent_formula(budget, co2, months):
    p = project(budget, co2, months)
    expected_components = reference_components(budget, co2, 7)
    actual_total, actual_components, _, _ = _project_scores(p, "Europe")
    assert actual_components == pytest.approx(expected_components, abs=1e-12)
    assert actual_total == expected_total(expected_components, months)
    assert calculate_esg_score(p, "Europe") == actual_total


def test_roadmap_control_values_and_budget_contribution():
    low, high = project(50_000), project(150_000)
    assert calculate_esg_score(low, "Europe") == 42.08
    assert calculate_esg_score(high, "Europe") == 63.26
    low_c = reference_components(50_000, 150, 7)
    high_c = reference_components(150_000, 150, 7)
    assert low_c[:2] == pytest.approx(high_c[:2], abs=1e-12)
    assert round(low_c[2] * 100, 2) == 13.64
    assert round(high_c[2] * 100, 2) == 84.26
    # All +21.18 total points come from the 30%-weighted economic component.
    assert round((high_c[2] - low_c[2]) * 30, 2) == 21.18


def test_co2_saturates_at_500_tonnes_per_year():
    c150 = reference_components(150_000, 150, 7)
    c500 = reference_components(150_000, 500, 7)
    c1000 = reference_components(150_000, 1_000, 7)
    assert c500[0] == c1000[0]
    assert calculate_esg_score(project(co2=500), "Europe") == 80.20
    assert calculate_esg_score(project(co2=1_000), "Europe") == 80.20
    assert calculate_esg_score(project(co2=150), "Europe") < 80.20
    assert round((c500[0] - c150[0]) * 40, 2) == 16.94


@pytest.mark.parametrize("months,factor", [(36, 1.0), (37, 0.95), (48, 0.95), (49, 0.9)])
def test_duration_penalty_has_strict_boundaries(months, factor):
    components = reference_components(150_000, 150, 7)
    expected = round(sum(x * w for x, w in zip(components, (0.4, 0.3, 0.3)))
                     * factor * 100, 2)
    assert calculate_esg_score(project(months=months), "Europe") == expected


def test_budget_70_economic_threshold_is_not_project_value_guidance():
    """Current UI advice threshold is mathematical; it is not an ROI finding."""
    cb = GERMANY
    pivot = max(20_000.0, min(cb["gdp_per_capita"], 80_000.0))
    bonus = 0.10 * math.tanh((cb["gdp_per_capita"] - 20_000) / 30_000)

    def economic(budget):
        sig = 1 / (1 + math.exp(-2.5 * (budget / pivot - 2)))
        return min(0.85, sig * 0.9 + bonus)

    # At the control budget the economic component is below 70, while a
    # higher budget can cross it; that says nothing about cost effectiveness.
    assert economic(150_000) == pytest.approx(0.842563, abs=1e-6)
    assert economic(150_000) >= 0.7
    assert economic(50_000) < 0.7
