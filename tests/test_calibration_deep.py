"""Deep tests for calibration module."""
import pytest
from starlette.testclient import TestClient
from app.main import app

client = TestClient(app, raise_server_exceptions=False)
PROJECT = {"budget": 100000, "co2_reduction": 50, "social_impact": 7, "duration_months": 12}

def test_calibration_predict():
    r = client.post("/api/v1/predict/uncertainty", json=PROJECT)
    assert r.status_code == 200, r.text

def test_calibration_keeps_no_history_endpoint():
    """Neither path has ever existed, and the test accepted their 404 as a pass.

    The calibration API is `/calibration/brier`, `/calibration/reliability`,
    `/calibration/discrepancy`, `/model/reliability-diagram` and
    `/predict/uncertainty`; each is exercised elsewhere in this file or in
    tests/test_calibration_boost.py. Nothing stores a calibration history.
    """
    for absent in ("/api/v1/calibration/history", "/api/v1/analytics/calibration/history"):
        assert client.get(absent).status_code == 404, (
            f"{absent} now answers; if calibration gained a history, this test "
            f"should read it rather than deny it"
        )

def test_calibration_compare():
    """Compare model outputs for one flat project, never a default row for a batch."""
    path = "/api/v1/calibration/discrepancy"
    response = client.post(path, json=PROJECT)
    assert response.status_code == 200, response.text
    assert set(response.json()["models"]) == {"rf_v1", "stacking_v2", "calibrated_v2"}
    assert client.post(path, json={"projects": [PROJECT, PROJECT]}).status_code == 422

def test_calibration_recalibrate():
    """Brier score over predictions and outcomes.

    This posted a project, which is not that, and passed on the 422;
    `/calibration/recalibrate`, its fallback, does not exist.
    """
    r = client.post("/api/v1/calibration/brier",
                    json={"probs": [0.2, 0.7, 0.9, 0.1], "labels": [0, 1, 1, 0]})
    assert r.status_code == 200, r.text
    assert "brier" in r.json()


def test_calibration_reliability_matches_the_demo_contract():
    """Exercise the mounted calibration API with two occupied bins and eight empty ones."""
    data = {
        "probs": [0.25] * 40 + [0.75] * 40,
        "labels": [1] * 12 + [0] * 28 + [1] * 28 + [0] * 12,
        "n_bins": 10,
    }
    path = "/api/v1/calibration/reliability"
    response = client.post(path, json=data)
    assert response.status_code == 200
    assert response.json() == {
        "n_samples": 80, "n_bins": 10, "base_rate": 0.5,
        "brier": 0.2125, "ece": 0.05,
        "murphy": {"reliability": 0.0025, "resolution": 0.04, "uncertainty": 0.25},
        "curve": {
            "bin_lower": [i / 10 for i in range(10)],
            "bin_upper": [(i + 1) / 10 for i in range(10)],
            "mean_predicted": [None, None, 0.25, None, None, None, None, 0.75, None, None],
            "mean_observed": [None, None, 0.3, None, None, None, None, 0.7, None, None],
            "count": [0, 0, 40, 0, 0, 0, 0, 40, 0, 0],
        },
    }
    assert client.post(path, json={**data, "labels": [1]}).status_code == 422


@pytest.mark.parametrize("method", ["brier", "reliability"])
def test_calibration_exact_boundary(method):
    response = client.post("/api/v1/calibration/" + method, json={
        "probs": [0.29, 0.30, 0.31], "labels": [0, 1, 1], "n_bins": 10,
    })
    assert response.status_code == 200
    data = response.json()
    assert data["brier"] == .350067
    # ECE = (.29 + 2 * (1 - .305)) / 3. The lower bin contains only .29.
    assert data["ece"] == .56
    if method == "reliability":
        assert data["curve"]["count"][2:4] == [1, 2]
        assert data["curve"]["mean_observed"][2:4] == [0, 1]
        assert data["murphy"]["reliability"] == .35005


@pytest.mark.parametrize("method", ["brier", "reliability"])
@pytest.mark.parametrize("invalid", [
    {"probs": [True]}, {"labels": [False]}, {"probs": ["0.5"]},
    {"labels": ["1"]}, {"labels": [0.5]}, {"n_bins": "10"},
])
def test_calibration_bad_type(method, invalid):
    endpoint = "/api/v1/calibration/" + method
    response = client.post(endpoint, json={"probs": [.5], "labels": [1], **invalid})
    assert response.status_code == 422


def test_calibration_numeric_endpoints():
    response = client.post("/api/v1/calibration/reliability", json={
        "probs": [0, 1], "labels": [0.0, 1.0], "n_bins": 2,
    })
    assert response.status_code == 200
    assert response.json()["curve"]["count"] == [1, 1]
    assert response.json()["ece"] == 0
