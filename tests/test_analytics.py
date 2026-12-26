"""Tests for analytics endpoints: Monte Carlo, benchmarks, model compare."""
import pytest
from fastapi.testclient import TestClient
from app.main import app

client = TestClient(app)

PROJECT = {
    "name": "Test", "budget": 100000, "co2_reduction": 50,
    "social_impact": 7, "duration_months": 24, "region": "Germany"
}


import pytest

class TestMonteCarlo:
    """Tests for /analytics/monte-carlo, which now returns 410 Gone (Finding 6 fix).

    The endpoint used an incorrect ESG formula and has been removed. These tests
    now verify that it returns 410 with the correct replacement information.
    """
    pytestmark = pytest.mark.timeout(60)

    def test_default_params(self):
        """The endpoint returns 410 Gone regardless of parameters."""
        r = client.post("/api/v1/analytics/monte-carlo", json=PROJECT)
        assert r.status_code == 410
        d = r.json()
        assert "detail" in d
        assert d["detail"]["replacement"] == "/api/v1/evaluate/monte-carlo"

    def test_custom_simulations(self):
        """Returns 410 even with custom simulations parameter."""
        data = {**PROJECT, "simulations": 100}
        r = client.post("/api/v1/analytics/monte-carlo", json=data)
        assert r.status_code == 410

    def test_max_simulations_cap(self):
        """Pydantic validation (Field(le=10000)) still rejects invalid values."""
        data = {**PROJECT, "simulations": 99999}
        r = client.post("/api/v1/analytics/monte-carlo", json=data)
        assert r.status_code == 422

    def test_max_simulations_valid(self):
        """Returns 410 even with valid max simulations."""
        data = {**PROJECT, "simulations": 10000}
        r = client.post("/api/v1/analytics/monte-carlo", json=data)
        assert r.status_code == 410

    def test_score_stats_keys(self):
        """Returns 410 (no score_stats in response anymore)."""
        r = client.post("/api/v1/analytics/monte-carlo", json=PROJECT)
        assert r.status_code == 410
        assert "detail" in r.json()

    def test_risk_distribution_sums(self):
        """Returns 410 (no risk_distribution in response anymore)."""
        r = client.post("/api/v1/analytics/monte-carlo", json=PROJECT)
        assert r.status_code == 410

    def test_different_regions(self):
        """Returns 410 for all regions."""
        for region in ["Germany", "Brazil", "Nigeria", "Japan"]:
            data = {**PROJECT, "region": region}
            r = client.post("/api/v1/analytics/monte-carlo", json={**data, "simulations": 50})
            assert r.status_code == 410


class TestModelCompare:
    path = "/api/v1/analytics/model-compare"

    @pytest.mark.parametrize("co2", [0, 0.25, 10000])
    def test_compare_uses_the_submitted_project_in_both_formats(self, monkeypatch, co2):
        from app import main
        from app.api.analytics import ModelCompareRequest

        captured = []
        original = main.make_features

        def features(project, **kwargs):
            captured.append((project.budget, project.co2_reduction, project.social_impact, project.duration_months))
            return original(project, **kwargs)

        monkeypatch.setattr(main, "make_features", features)
        short = dict(name="Check", budget=12345.25, co2_reduction=co2, social_impact=9,
                     duration_months=36, region="France")
        long = dict(project_name="Check", budget_usd="12345.25", co2_reduction_tons_per_year=str(co2),
                    social_impact_score="9", project_duration_months="36", country="France")
        outputs = []
        for project in (long, short, {**short, **long}):
            response = client.post(self.path, json=project)
            assert response.status_code == 200
            assert captured[-1] == (12345.25, co2, 9, 36)
            assert ModelCompareRequest.model_validate(project).model_dump() == short
            outputs.append(response.json())
        assert len(captured) == 3
        assert outputs[0] == outputs[1] == outputs[2]

    @pytest.mark.parametrize("body", [
        {"project": PROJECT}, {"projects": [PROJECT]}, [PROJECT],
        {"name": "Check", "project_name": "Other"},
        {"region": "France", "country": "Germany"},
        {"budget": 12000, "budget_usd": 13000},
        {"co2_reduction": 170, "co2_reduction_tons_per_year": 0},
        {"social_impact": 5, "social_impact_score": 8},
        {"duration_months": 24, "project_duration_months": 36},
        {"social_impact": True}, {"project_duration_months": True},
        {"co2_reduction": False}, {"co2_reduction_tons_per_year": None},
        {"budget": 10**400}, {"budget_usd": 1e15},
        {"budget_usd": "PRIVATE-VALUE"}, {"region": ["PRIVATE-VALUE"]},
        {"co2_reduction": 10000.01}, {"co2_reduction_tons_per_year": "inf"},
        {"duration_months": 1.5},
    ])
    def test_compare_refuses_invalid_or_conflicting_fields_without_echo(self, monkeypatch, body):
        from app import main

        def unexpected(*args, **kwargs):
            pytest.fail("invalid inputs reached model features")

        monkeypatch.setattr(main, "make_features", unexpected)
        response = client.post(self.path, json=body)
        assert response.status_code == 422
        assert "PRIVATE-VALUE" not in response.text
        assert '"input":' not in response.text

    def test_compare_keeps_legacy_defaults_for_omitted_fields(self):
        from app.api.analytics import ModelCompareRequest

        assert ModelCompareRequest.model_validate({}).model_dump() == {
            "name": "Test Project", "budget": 100000, "co2_reduction": 50,
            "social_impact": 7, "duration_months": 24, "region": "Germany",
        }

    def test_compare_returns_the_loaded_models(self):
        import app.main as main

        r = client.post("/api/v1/analytics/model-compare", json=PROJECT)
        assert r.status_code == 200
        d = r.json()
        assert "models" in d
        for name in ["RandomForest", "StackingEnsemble"]:
            assert name in d["models"]
        # XGBoost returns one probability for every project (finding 9) and is
        # no longer served in any comparison.
        assert "XGBoost" not in d["models"]
        # The neural network appears only when its weights are loaded (#320, #323):
        # it used to be a hand-written formula that was always present.
        assert ("NeuralNet" in d["models"]) == (main.nn_model is not None)

    def test_compare_has_best_model(self):
        r = client.post("/api/v1/analytics/model-compare", json=PROJECT)
        d = r.json()
        assert d["best_model"] in d["models"]

    def test_compare_probabilities_range(self):
        r = client.post("/api/v1/analytics/model-compare", json=PROJECT)
        for name, info in r.json()["models"].items():
            assert 0 <= info["probability"] <= 100
            assert info["prediction"] in (0, 1)


class TestCountryBenchmark:
    def test_all_benchmark_countries(self):
        for country in ["Germany", "France", "Japan", "Brazil"]:
            r = client.get(f"/api/v1/analytics/country-benchmark/{country}")
            assert r.status_code == 200
            assert r.json()["country"] == country

    def test_united_states_supported_or_global(self):
        r = client.get("/api/v1/analytics/country-benchmark/United States")
        assert r.status_code == 200
        assert r.json()["country"] in ["United States", "Global Average"]

    def test_unknown_returns_global(self):
        r = client.get("/api/v1/analytics/country-benchmark/Narnia")
        assert r.status_code == 200
        assert r.json()["country"] == "Global Average"

    def thas_keys(self):
        r = client.get("/api/v1/analytics/country-benchmark/Germany")
        bench = r.json()["benchmarks"]
        for key in ["co2_per_capita", "renewable_share", "esg_rank", "hdi"]:
            assert key in bench


class TestCountryRanking:
    def test_ranking_sorted(self):
        r = client.get("/api/v1/analytics/country-ranking")
        assert r.status_code == 200
        data = r.json()["data"]
        ranks = [d["esg_rank"] for d in data]
        assert ranks == sorted(ranks)

    def test_ranking_has_country_field(self):
        r = client.get("/api/v1/analytics/country-ranking")
        resp = r.json()
        assert "total" in resp
        assert "data" in resp
        for item in resp["data"]:
            assert "country" in item
            assert "esg_rank" in item

# --- Monte Carlo & Model Compare ---

def test_monte_carlo_basic():
    """POST /analytics/monte-carlo now returns 410 Gone (Finding 6 fix)."""
    r = client.post("/api/v1/analytics/monte-carlo", json={
        "name": "Test", "budget": 100000, "co2_reduction": 50,
        "social_impact": 7, "duration_months": 24,
        "region": "Germany", "simulations": 10
    })
    assert r.status_code == 410
    data = r.json()
    assert "detail" in data
    detail = data["detail"]
    assert detail["replacement"] == "/api/v1/evaluate/monte-carlo"

def test_monte_carlo_invalid():
    """Validation still happens before the 410 Gone."""
    r = client.post("/api/v1/analytics/monte-carlo", json={
        "budget": -1, "simulations": 5
    })
    assert r.status_code == 422

def test_model_compare_basic():
    r = client.post("/api/v1/analytics/model-compare", json={
        "budget": 100000, "co2_reduction": 50,
        "social_impact": 7, "duration_months": 24
    })
    assert r.status_code == 200
    data = r.json()
    assert "models" in data
    assert "RandomForest" in data["models"]
    assert "XGBoost" not in data["models"]  # finding 9

def test_model_compare_invalid():
    r = client.post("/api/v1/analytics/model-compare", json={"budget": -1})
    assert r.status_code == 422

# _run_monte_carlo was removed in Finding 6 fix - it used an incorrect ESG formula
