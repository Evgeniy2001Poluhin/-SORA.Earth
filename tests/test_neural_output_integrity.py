"""Reject malformed outputs from an already loaded neural network."""

import numpy as np
import pytest
import torch
from fastapi.testclient import TestClient

import app.api.predict as predict_api
import app.main as main


PROJECT = {
    "name": "Synthetic solar project",
    "budget": 420000,
    "co2_reduction": 900,
    "social_impact": 6.5,
    "duration_months": 20,
    "category": "Solar Energy",
    "region": "Europe",
}


class StubNetwork:
    def __init__(self, output):
        self.output = output

    def eval(self):
        return self

    def __call__(self, _features):
        return self.output


def tensor(values):
    return torch.tensor(values, dtype=torch.float32)


@pytest.mark.parametrize("value", [0.0, 1.0, 0.37])
def test_single_finite_probability_is_accepted(monkeypatch, value):
    monkeypatch.setattr(main, "nn_model", StubNetwork(tensor([[value]])))
    monkeypatch.setattr(predict_api, "log_prediction", lambda *args: None)
    monkeypatch.setattr(predict_api, "cache_get", lambda *_: {"probability": 45})
    monkeypatch.setattr(predict_api, "cache_set", lambda *_: pytest.fail("unversioned weights"))
    response = TestClient(main.app).post("/api/v1/predict/neural", json=PROJECT)
    assert response.status_code == 200
    assert response.json()["probability"] == round(value * 100, 2)


@pytest.mark.parametrize(
    "output",
    [
        torch.tensor([[1]], dtype=torch.int64),
        tensor([0.4, 0.6]),       # extra row / flattened output
        tensor([[0.4, 0.6]]),     # extra column
        tensor([[float("nan")]]),
        tensor([[float("inf")]]),
        tensor([[-0.01]]),
        tensor([[1.01]]),
    ],
)
@pytest.mark.parametrize("route", ["neural", "stacking", "compare"])
def test_malformed_loaded_network_output_is_503_without_shared_record(
    monkeypatch, output, route
):
    monkeypatch.setattr(main, "nn_model", StubNetwork(output))
    events = []
    monkeypatch.setattr(predict_api, "cache_set", lambda *args: events.append("cache"))
    monkeypatch.setattr(predict_api, "log_prediction", lambda *args: events.append("log"))
    monkeypatch.setattr(predict_api, "_log_csv", lambda *args: events.append("csv"), raising=False)
    monkeypatch.setattr(predict_api, "cache_get", lambda *_: None)

    payload = {"projects": [PROJECT]} if route == "compare" else PROJECT
    response = TestClient(main.app).post(f"/api/v1/predict/{route}", json=payload)

    assert response.status_code == 503
    assert "probability" not in response.json()
    assert response.headers["cache-control"] == "private, no-store"
    assert events == []


def test_reloading_network_mid_comparison_does_not_change_rows_or_columns(monkeypatch, client):
    class RemovedAfterFirstRow(StubNetwork):
        def __call__(self, _features):
            monkeypatch.setattr(main, "nn_model", None)
            return self.output

    monkeypatch.setattr(main, "nn_model", RemovedAfterFirstRow(tensor([[.4]])))
    body = {"projects": [PROJECT, {**PROJECT, "name": "Second"}]}
    first = client.post("/api/v1/predict/compare", json=body).json()
    assert [row["probability"] for row in first["NeuralNet"]["results"]] == [40, 40]
    assert all(row["base_models"]["nn"] == 40 for row in first["projects"])
    second = client.post("/api/v1/predict/compare", json=body).json()
    assert "NeuralNet" not in second
    assert all(set(row["base_models"]) == {"rf"} for row in second["projects"])


def test_stacking_with_unversioned_weights_bypasses_shared_cache(monkeypatch, client):
    monkeypatch.setattr(main, "nn_model", StubNetwork(tensor([[.125]])))
    monkeypatch.setattr(predict_api, "log_prediction", lambda *args: None)
    monkeypatch.setattr(predict_api, "cache_get", lambda *_: pytest.fail("stale network result"))
    monkeypatch.setattr(predict_api, "cache_set", lambda *_: pytest.fail("unversioned weights"))
    response = client.post("/api/v1/predict/stacking", json=PROJECT)
    assert response.status_code == 200
    assert response.json()["base_models"]["nn"] == 12.5
