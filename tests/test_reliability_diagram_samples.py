"""Reliability diagram accepts only complete, binary labeled RF samples."""
import csv
import sys
from types import SimpleNamespace

import numpy as np
import pandas as pd
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import app
from app.api import calibration


FIELDS = ["budget", "co2_reduction", "social_impact", "duration_months", "category", "region", "success"]


class Forest:
    def __init__(self, *, bad_last=False):
        self.bad_last = bad_last

    def predict_proba(self, rows):
        result = np.array([[0.4, 0.6] if i % 2 else [0.6, 0.4] for i in range(len(rows))])
        if self.bad_last:
            result[-1] = [np.nan, np.nan]
        return result


def _write_projects(path, *, count=24, updates=None):
    updates = updates or {}
    with path.open("w", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=FIELDS)
        writer.writeheader()
        for i in range(count):
            row = {"budget": 10000 + i, "co2_reduction": 50 + i, "social_impact": 40 + i,
                   "duration_months": 12 + i, "category": "Solar", "region": "Europe", "success": i % 2}
            row.update(updates.get(i, {}))
            writer.writerow(row)


@pytest.fixture
def endpoint(monkeypatch, tmp_path):
    data = tmp_path / "data"
    data.mkdir()
    forest = Forest()
    runtime = SimpleNamespace(
        ensemble_model_v2=None, rf_model=forest, champion=SimpleNamespace(model=forest, scaler=object()),
        make_features=lambda row, **_: pd.DataFrame([[row.budget]], columns=["budget"]),
    )
    with monkeypatch.context() as patch:
        patch.setitem(sys.modules, "app.main", runtime)
        patch.setattr(app, "main", runtime, raising=False)
        patch.setattr(calibration, "data_dir", lambda: str(data))
        api = FastAPI()
        api.include_router(calibration.router, prefix="/api/v1")
        with TestClient(api, raise_server_exceptions=False) as client:
            yield client, data, runtime


def _assert_private_503(response):
    assert response.status_code == 503
    assert response.headers["cache-control"] == "private, no-store"
    assert "x-metrics" not in response.headers
    assert set(response.headers).isdisjoint({"x-samples"})
    assert response.content and all(s not in response.text.lower() for s in ("budget", "co2_reduction", "social_impact", "traceback", "exception"))


def test_complete_binary_samples_produce_rf_diagram(endpoint):
    client, data, _ = endpoint
    _write_projects(data / "projects.csv")
    response = client.get("/api/v1/model/reliability-diagram")
    assert response.status_code == 200
    assert response.headers["x-samples"] == "24"
    assert "rf_v1" in response.headers["x-metrics"]


@pytest.mark.parametrize("updates", [
    {3: {"success": "0.5"}},
    {3: {"success": "1.000000000000000001"}},
    {3: {"success": ""}},
    {3: {"success": "2"}},
    {3: {"social_impact": ""}},
    {3: {"co2_reduction": "inf"}},
    {3: {"success": "true"}},
    {3: {"duration_months": -1}},
])
def test_invalid_label_or_missing_measurement_fails_closed(endpoint, updates):
    client, data, _ = endpoint
    _write_projects(data / "projects.csv", updates=updates)
    _assert_private_503(client.get("/api/v1/model/reliability-diagram"))


def test_single_class_fails_closed(endpoint):
    client, data, _ = endpoint
    _write_projects(data / "projects.csv", updates={i: {"success": 1} for i in range(24)})
    _assert_private_503(client.get("/api/v1/model/reliability-diagram"))


def test_invalid_prediction_on_last_row_fails_closed(endpoint):
    client, data, runtime = endpoint
    _write_projects(data / "projects.csv")
    runtime.champion.model.bad_last = True
    _assert_private_503(client.get("/api/v1/model/reliability-diagram"))


@pytest.mark.parametrize("bad_row", [[.3, .9], [0, 1.01], [True, False], ["0.25", "0.75"], [0.4]])
def test_both_columns_checked_on_every_row(endpoint, bad_row):
    client, data, runtime = endpoint
    _write_projects(data / "projects.csv")
    runtime.champion.model.predict_proba = lambda x: [[.2, .8]] * (len(x) - 1) + [bad_row]
    _assert_private_503(client.get("/api/v1/model/reliability-diagram"))


@pytest.mark.parametrize("fault", ["wrong-order", "too-short", "extra", "predict-error"])
def test_invalid_inference_contract_is_private(endpoint, fault):
    client, data, runtime = endpoint
    _write_projects(data / "projects.csv")
    model = runtime.champion.model
    if fault == "wrong-order":
        model.classes_ = [1, 0]
    elif fault == "predict-error":
        def fail(_x):
            raise RuntimeError("PRIVATE")
        model.predict_proba = fail
    else:
        model.predict_proba = lambda x: np.tile([.2, .8], (len(x) + (1 if fault == "extra" else -1), 1))
    response = client.get("/api/v1/model/reliability-diagram")
    _assert_private_503(response)
    assert "PRIVATE" not in response.text


@pytest.mark.parametrize("column", ["budget", "duration_months", "co2_reduction", "social_impact", "success"])
def test_missing_input_column_cannot_be_filled_with_defaults(endpoint, column):
    client, data, _ = endpoint
    path = data / "projects.csv"
    _write_projects(path)
    pd.read_csv(path).drop(columns=[column]).to_csv(path, index=False)
    _assert_private_503(client.get("/api/v1/model/reliability-diagram"))


def test_legacy_label_accepted_only_when_unambiguous(endpoint):
    client, data, _ = endpoint
    path = data / "projects.csv"
    _write_projects(path)
    frame = pd.read_csv(path).rename(columns={"success": "is_successful"})
    frame.to_csv(path, index=False)
    assert client.get("/api/v1/model/reliability-diagram").status_code == 200
    frame["success"] = 1 - frame["is_successful"]
    frame.to_csv(path, index=False)
    _assert_private_503(client.get("/api/v1/model/reliability-diagram"))

def test_absent_csv_is_distinct_from_insufficient_input(endpoint):
    client, data, _ = endpoint
    result = client.get("/api/v1/model/reliability-diagram")
    assert result.status_code == 404
    assert result.headers["cache-control"] == "private, no-store"
    _write_projects(data / "projects.csv", count=19)
    _assert_private_503(client.get("/api/v1/model/reliability-diagram"))
