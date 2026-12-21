"""A slider setting is a scenario input, including at the extremes."""
import json

import pytest

from app.services import copilot
from app.services.copilot_templates import generate_smart_explanation

FEATURES = dict(budget=500000, social_impact=8.5, co2_reduction=0, duration_months=12)
FACTORS = [
    "budget", "duration_months", "co2_reduction", "social_impact",
    "efficiency_score", "country_gdp_per_capita", None,
]


@pytest.mark.parametrize("factor", FACTORS)
def test_slider_alone_cannot_decide_funding_or_claim_a_real_outcome(factor):
    effects = [{"feature": factor, "shap_value": -0.02}] if factor else []
    answers = [generate_smart_explanation(p, FEATURES, effects) for p in (0, 0.55, 1)]
    for answer in answers:
        summary = answer["executive_summary"].lower()
        assert "assumption" in summary
        assert "success probability" not in summary
        assert "12,720" not in summary
        assert "funding" not in answer["recommendation"].lower()
    assert len({a["recommendation"] for a in answers}) == 1
    assert len({tuple(a["risks"]) for a in answers}) == 1


def test_template_fallback_is_also_safe(monkeypatch):
    def fail(**_):
        raise ValueError("unavailable")
    monkeypatch.setattr(copilot, "generate_smart_explanation", fail)
    answer = copilot.explain_prediction(0.99, FEATURES)
    assert "assumption" in answer["verdict"]["label"].lower()
    assert "assumption" in answer["executive_summary"].lower()
    assert "funding" not in answer["recommendation"].lower()
    assert answer["confidence"] == "unassessed"


@pytest.mark.parametrize("p", [-0.01, 1.01, True, "0.99"])
@pytest.mark.parametrize("suffix", ["", "/stream"])
def test_invalid_assumption_refused_before_retrieval_or_write(client, monkeypatch, p, suffix):
    from app.api import copilot_api
    monkeypatch.setattr(copilot_api, "explain_prediction", lambda **_: pytest.fail("accepted invalid assumption"))
    reply = client.post("/api/v1/copilot/explain" + suffix, json={"probability":p, "features":FEATURES})
    assert reply.status_code == 422


def test_assumption_and_zero_are_preserved_in_both_formats(client, monkeypatch):
    from app.api import copilot_api
    monkeypatch.setattr(copilot_api, "_retrieve_sources", lambda query, k: [])
    monkeypatch.setattr(copilot_api, "_persist_explain", lambda *_: None)
    body = {"probability": 0.99, "features":FEATURES, "shap_values":[{"feature":"co2_reduction","shap_value":-0.1}]}
    reply = client.post("/api/v1/copilot/explain", json=body)
    assert reply.status_code == 200
    normal = reply.json()
    assert normal["probability"] == 0.99
    assert "assumption" in normal["verdict"]["label"].lower()
    assert "0 t/yr" in normal["rag_query"]
    assert "8.5" in normal["rag_query"]
    assert "ML probability" not in normal["rag_query"]
    assert "0 t" in normal["executive_summary"]
    streamed = client.post("/api/v1/copilot/explain/stream?speed=fast", json=body)
    assert streamed.status_code == 200
    frames = [json.loads(line[6:]) for line in streamed.text.splitlines() if line.startswith("data: ")]
    assert frames[0]["probability"] == body["probability"]
    assert frames[-1]["type"] == "done"
    text = "".join(f["value"] for f in frames if f["type"] == "token")
    assert normal["executive_summary"] in text and normal["recommendation"] in text
    assert "assumption" in text.lower()
