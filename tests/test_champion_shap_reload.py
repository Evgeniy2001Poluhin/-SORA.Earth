"""Execute reload with synthetic objects, never pickle files or app startup."""
import sys
from types import ModuleType, SimpleNamespace

from fastapi import HTTPException, Response
import pandas as pd
import pytest

import app
from app import model_loader
from app.api.predict import shap_explain


@pytest.fixture
def serving(monkeypatch):
    running = ModuleType("app.main")
    # conftest.clear_dependency_overrides imports `app` from app.main on teardown,
    # and it runs before monkeypatch restores sys.modules.
    running.app = SimpleNamespace(dependency_overrides={})
    running.rf_model = object()
    running.explainer_shap = object()
    running.FEATURE_COLS = ["budget", "co2_reduction", "social_impact", "duration_months",
                            "budget_per_month", "co2_per_dollar", "efficiency_score", "year", "quarter"]
    running.model_identity = lambda model, current: "active:synthetic"
    running.make_features = lambda value, *, feature_scaler: pd.DataFrame(
        [[0.0] * 9], columns=running.FEATURE_COLS)
    monkeypatch.setitem(sys.modules, "app.main", running)
    monkeypatch.setattr(app, "main", running, raising=False)
    model = SimpleNamespace(classes_=[0, 1], predict_proba=lambda frame: [[0.25, 0.75]])
    champion = SimpleNamespace(model=model, scaler=object(), best_threshold=0.5,
                               meta={"version": "new"}, metrics={},
                               source=SimpleNamespace(run_id="synthetic-run", version="new"))
    calls = []

    def load(*, recover_first):
        calls.append(recover_first)
        return champion

    monkeypatch.setattr(model_loader, "load_champion", load)
    return running, champion, calls


def endpoint():
    project = SimpleNamespace(budget=150000, co2_reduction=0, social_impact=9, duration_months=36)
    return shap_explain(project, Response())


def test_failed_rebuild_does_not_explain_new_model_with_old_explainer(serving, monkeypatch, caplog):
    running, champion, calls = serving
    old_explainer = running.explainer_shap

    def broken(model):
        assert model is champion.model
        raise RuntimeError("synthetic unsupported model")

    monkeypatch.setitem(sys.modules, "shap", SimpleNamespace(TreeExplainer=broken))
    source = model_loader.reload_champion()
    assert running.rf_model is champion.model
    assert running.scaler is champion.scaler
    assert running.model_source is source is champion.source
    assert calls == [True]
    assert running.explainer_shap is None, "stale explainer survived champion replacement"
    assert running.explainer_shap is not old_explainer
    assert "SHAP could not be rebuilt" in caplog.text
    with pytest.raises(HTTPException) as exc:
        endpoint()
    assert exc.value.status_code == 503


def test_successful_rebuild_uses_new_model_and_preserves_response(serving, monkeypatch):
    running, champion, _ = serving
    values = [0.25] + [0.0] * 8
    explainer = SimpleNamespace(expected_value=[0.5, 0.5],
                                shap_values=lambda features: [[[-x for x in values]], [values]])
    models = []

    def build(model):
        models.append(model)
        return explainer

    monkeypatch.setitem(sys.modules, "shap", SimpleNamespace(TreeExplainer=build))
    model_loader.reload_champion()
    assert models == [champion.model]
    assert running.explainer_shap is explainer
    assert champion.explainer is explainer
    assert endpoint() == {"feature_names": running.FEATURE_COLS, "shap_values": values}


def test_later_reload_recovers_explanation_after_failed_rebuild(serving, monkeypatch):
    running, _, _ = serving

    def broken(model):
        raise RuntimeError("synthetic first attempt")

    module = SimpleNamespace(TreeExplainer=broken)
    monkeypatch.setitem(sys.modules, "shap", module)
    model_loader.reload_champion()
    assert running.explainer_shap is None
    replacement = object()
    module.TreeExplainer = lambda model: replacement
    model_loader.reload_champion()
    assert running.explainer_shap is replacement


def test_champion_load_failure_preserves_serving_pair(serving, monkeypatch):
    running, _, _ = serving
    old_pair = (running.rf_model, running.explainer_shap)

    def broken(*, recover_first):
        raise RuntimeError("synthetic champion load failure")

    monkeypatch.setattr(model_loader, "load_champion", broken)
    with pytest.raises(RuntimeError, match="champion load failure"):
        model_loader.reload_champion()
    assert (running.rf_model, running.explainer_shap) == old_pair


def test_unavailable_handler_refuses_before_feature_work(serving):
    running, champion, _ = serving
    running.champion = champion
    running.explainer_shap = None

    def unexpected(*args, **kwargs):
        raise AssertionError("features should not be built when SHAP is unavailable")

    running.make_features = unexpected
    with pytest.raises(HTTPException) as exc:
        endpoint()
    assert exc.value.status_code == 503


def test_late_rebuild_cannot_replace_the_newer_explainer(serving, monkeypatch):
    running, first, _ = serving
    other = SimpleNamespace(**vars(first))
    other.model = SimpleNamespace(classes_=[0, 1], predict_proba=lambda frame: [[0.5, 0.5]])
    first_tree, other_tree = object(), object()

    def build(model):
        if model is first.model:
            # A second reload publishes its complete snapshot during the first build.
            monkeypatch.setattr(model_loader, "load_champion", lambda **kwargs: other)
            model_loader.reload_champion()
            return first_tree
        assert model is other.model
        return other_tree

    monkeypatch.setitem(sys.modules, "shap", SimpleNamespace(TreeExplainer=build))
    model_loader.reload_champion()
    assert running.champion is other
    assert running.explainer_shap is other_tree is other.explainer
    assert first.explainer is first_tree
