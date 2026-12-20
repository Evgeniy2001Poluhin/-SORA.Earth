"""POST /analytics/model-compare returns real model predictions (#323).

It used to compute four probabilities from hand-written linear formulas and
label them RandomForest / XGBoost / NeuralNet / StackingEnsemble -- numbers that
never touched a model, served to the compare panel. It now runs the same models
the prediction routes run, so the "RandomForest" probability is the one
`rf_model` actually produces, and the neural network appears only when loaded.

XGBoost removed (FINDING-9): returns constant 93.73% for every project, so it
no longer appears in model-compare output.
"""
URL = "/api/v1/analytics/model-compare"
PAYLOAD = {"budget": 150000, "co2_reduction": 60, "social_impact": 7, "duration_months": 12}


def _real_probs():
    import app.main as m
    from app.api.predict import _base_probabilities
    from app.validators import ProjectInput as Legacy

    legacy = Legacy(budget=PAYLOAD["budget"], co2_reduction=PAYLOAD["co2_reduction"],
                    social_impact=PAYLOAD["social_impact"], duration_months=PAYLOAD["duration_months"])
    feats_9 = m.make_features_base(legacy)
    feats_7 = m.make_features_xgb(legacy)
    return _base_probabilities(m.rf_model, m.xgb_model, m.nn_model, feats_9, feats_7)


def test_the_random_forest_probability_is_the_models_own(client):
    real = _real_probs()
    body = client.post(URL, json=PAYLOAD).json()

    assert body["models"]["RandomForest"]["probability"] == round(real["rf"] * 100, 2), (
        "the RandomForest number is not what rf_model produced"
    )
    # XGBoost removed (FINDING-9): no longer in output


def test_the_neural_network_appears_only_when_loaded(client):
    import app.main as m

    body = client.post(URL, json=PAYLOAD).json()
    if m.nn_model is None:
        assert "NeuralNet" not in body["models"], (
            "NeuralNet was reported although its weights are not loaded (#320)"
        )
    else:
        assert "NeuralNet" in body["models"]


def test_reload_during_features_keeps_rf_transform_and_threshold_on_one_champion(client, monkeypatch):
    from types import SimpleNamespace
    import app.main as m
    import app.api.predict as predict

    old = SimpleNamespace(model=object(), scaler=object(), best_threshold=0.25)
    new = SimpleNamespace(model=object(), scaler=object(), best_threshold=0.75)
    monkeypatch.setattr(m, "champion", old)
    monkeypatch.setattr(m, "rf_model", old.model)
    monkeypatch.setattr(m, "scaler", old.scaler)
    monkeypatch.setattr(m, "best_threshold", old.best_threshold)
    transformed = object()
    seen_scalers = []

    def build(*args, **kwargs):
        seen_scalers.append(kwargs.get("feature_scaler"))
        monkeypatch.setattr(m, "champion", new)
        monkeypatch.setattr(m, "rf_model", new.model)
        monkeypatch.setattr(m, "scaler", new.scaler)
        monkeypatch.setattr(m, "best_threshold", new.best_threshold)
        return transformed

    monkeypatch.setattr(m, "make_features_base", build)
    monkeypatch.setattr(m, "make_features", build)
    monkeypatch.setattr(m, "make_features_xgb", lambda *_: object())
    observed = {}

    def probabilities(rf, _xgb, _nn, features, _xgb_features):
        observed.update(model=rf, features=features)
        return {"rf": 0.6}

    monkeypatch.setattr(predict, "_base_probabilities", probabilities)
    monkeypatch.setattr(predict, "_blend", lambda probs: probs["rf"])
    response = client.post(URL, json=PAYLOAD)

    assert response.status_code == 200, response.text
    assert observed == {"model": old.model, "features": transformed}
    assert seen_scalers == [old.scaler]
    assert response.json()["threshold"] == old.best_threshold
    assert response.json()["models"]["RandomForest"] == {"probability": 60.0, "prediction": 1}


def test_unusable_champion_scaler_returns_503_without_estimates(client, monkeypatch):
    from dataclasses import replace
    import app.main as m

    monkeypatch.setattr(m, "champion", replace(m.champion, scaler=None))
    response = client.post(URL, json=PAYLOAD)

    assert response.status_code == 503
    assert "models" not in response.json()
    assert "threshold" not in response.json()


def test_the_shape_and_ensemble_are_preserved(client):
    body = client.post(URL, json=PAYLOAD).json()
    assert set(body) == {"models", "best_model", "threshold"}
    assert "RandomForest" in body["models"]
    # XGBoost removed (FINDING-9)
    assert "XGBoost" not in body["models"]
    assert "StackingEnsemble" in body["models"]
    for entry in body["models"].values():
        assert set(entry) == {"probability", "prediction"}
    assert body["best_model"] in body["models"]
