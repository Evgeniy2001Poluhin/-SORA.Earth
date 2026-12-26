"""SORA.Earth - Co-Pilot for ESG prediction explanations with smart templates."""
import os

from app.services import llm_provider
import logging
from typing import Optional

log = logging.getLogger(__name__)

# Smart template-based explanations (replaces HuggingFace LLM)
from app.services.copilot_templates import generate_smart_explanation, get_probability_level


def _hf_enabled() -> bool:
    """Legacy check - always False now (HuggingFace removed)."""
    return False


def _hf_headers() -> dict:
    """Legacy function - not used anymore."""
    return {}


def stream_explanation_hf(base, features, project, probability, max_new_tokens=500):
    """Legacy function for HuggingFace streaming - now returns template-based text.

    Kept for backwards compatibility with streaming endpoint.
    """
    # Generate smart explanation and yield it word-by-word for streaming effect
    try:
        smart_explanation = generate_smart_explanation(
            probability=probability,
            features=features,
            shap_values=None
        )
        summary = smart_explanation.get("executive_summary", "")
        if summary:
            # Yield word by word for streaming effect
            for word in summary.split(" "):
                yield word + " "
    except Exception as e:
        log.warning("Smart template streaming failed: %s", e)
        yield f"[Co-Pilot template generation failed: {e}]"

FEATURE_RU = {
    "budget": "budget",
    "co2_reduction": "CO2 reduction",
    "social_impact": "social impact",
    "duration_months": "duration (months)",
    "budget_per_month": "budget per month",
    "co2_per_dollar": "annual CO2 reduction per USD 1,000",
    "efficiency_score": "efficiency score",
    "impact_ratio": "impact ratio",
    "budget_efficiency": "budget efficiency",
    "category_enc": "category",
    "region_enc": "region",
}


def _verdict(p):
    level = get_probability_level(p).lower()
    return {"label": f"{level.capitalize()} scenario assumption", "level": level}


def _drivers_from_shap(shap_values):
    if not shap_values:
        return {"positive": [], "negative": []}
    sorted_vals = sorted(shap_values, key=lambda x: abs(float(x.get("shap_value", 0))), reverse=True)
    pos = [x for x in sorted_vals if float(x.get("shap_value", 0)) > 0][:3]
    neg = [x for x in sorted_vals if float(x.get("shap_value", 0)) < 0][:3]

    def _fmt(items, sign):
        return [{
            "feature": x.get("feature"),
            "feature_label": FEATURE_RU.get(x.get("feature", ""), x.get("feature")),
            "shap_value": round(float(x.get("shap_value", 0)), 4),
            "direction": "increases" if sign > 0 else "decreases",
        } for x in items]

    return {"positive": _fmt(pos, +1), "negative": _fmt(neg, -1)}


def explain_prediction(probability, features, shap_values=None, project=None, model_version="v5", enrich=True):
    """Build structured explanation using smart template-based system.

    The new system uses a scenario matrix (probability level × top negative factor)
    to generate contextually appropriate explanations without requiring an LLM.
    """
    verdict = _verdict(probability)
    # A supplied number cannot establish confidence or feature effects.
    drivers = _drivers_from_shap(shap_values)

    response = {
        "verdict": verdict,
        "probability": probability,
        "confidence": "unassessed",
        "key_drivers": drivers,
        "model_version": model_version,
        "explanation_mode": "smart_template",
    }

    if not enrich:
        return response

    # Generate smart template-based explanation
    try:
        smart_explanation = generate_smart_explanation(
            probability=probability,
            features=features,
            shap_values=shap_values
        )
        response.update(smart_explanation)
    except Exception as e:
        log.warning("Smart template generation failed: %s", e)
        response["risks"] = []
        response["recommendation"] = "Review the original inputs. Detailed checks are unavailable."
        response["executive_summary"] = "The scenario assumption has no verified project outcome."

    return response



def _chat_completion(messages, max_tokens=350, temperature=0.4):
    """Call OpenRouter/OpenAI with model fallback. LLM_MODEL may be comma-separated."""
    import openai
    cfg = llm_provider.settings()
    client = openai.OpenAI(api_key=cfg["api_key"], base_url=cfg["base_url"])
    models = [m.strip() for m in cfg["model"].split(",") if m.strip()]
    last_err = None
    for model in models:
        try:
            return client.chat.completions.create(
                model=model, messages=messages,
                max_tokens=max_tokens, temperature=temperature,
            )
        except (openai.RateLimitError, openai.NotFoundError, openai.APIConnectionError) as e:
            last_err = e
            continue
    raise last_err if last_err else RuntimeError("No LLM model configured")


def _enrich_with_gpt(base, features, project):
    prompt = (
        "Rewrite this ESG project prediction explanation in natural language. "
        "Verdict: " + base["verdict"]["label"] + ". "
        "Probability: " + str(base["probability"]) + ". "
        "Drivers: " + str(base["key_drivers"]) + ". "
        "Risks: " + str(base["risks"]) + ". "
        "Give 2-3 sentence executive summary."
    )
    resp = _chat_completion([{"role": "user", "content": prompt}], max_tokens=300, temperature=0.4)
    base["executive_summary"] = resp.choices[0].message.content.strip()
    return base


def health():
    """Health check for Co-Pilot service."""
    mode = llm_provider.mode()

    return {
        "ok": True,
        # Disabled is a healthy state, not a degraded one: the verdict,
        # probability, drivers and risks never depended on an LLM.
        "llm_enabled": llm_provider.enabled(),
        "explanation_mode": mode,
        "llm_model": None,  # Template-based, no LLM
        "supported_features": list(FEATURE_RU.keys()),
        "scenario_matrix": {
            "probability_levels": ["LOW", "MODERATE", "HIGH"],
            "negative_factors": ["budget", "duration_months", "co2_reduction", "social_impact", "efficiency_score", "country_gdp_per_capita"],
            "total_scenarios": 18,  # 3 levels × 6 factors
        }
    }


# ============ Day 7: Audience presets + QA ============

_AUDIENCE_DIRECTIVES = {
    "executive": "Provide a concise executive summary with key drivers and a clear recommendation.",
    "investor":  "Focus on ROI: CO2 per dollar, payback, comparable benchmarks. End with explicit FUND / DO NOT FUND verdict and confidence level.",
    "auditor":   "Adopt a conservative, formal tone. Cite policy alignment, compliance risks, data lineage, and caveats. State all assumptions explicitly.",
    "operator":  "Focus on execution: timeline risks, KPIs to monitor, mitigation actions. Output 3-5 actionable next steps.",
}


def audience_directive(audience: str) -> str:
    return _AUDIENCE_DIRECTIVES.get((audience or "executive").lower(),
                           _AUDIENCE_DIRECTIVES["executive"])


def answer_qa(question: str, context: str, sources: list, audience: str = "executive") -> dict:
    """Follow-up QA in a Co-Pilot session. Uses GPT if available, otherwise deterministic fallback."""
    src_block = ""
    if sources:
        src_block = "\n\nRetrieved knowledge:\n" + "\n".join(
            f"- [{s.get('id','?')}] {s.get('title','')}: {s.get('excerpt','')[:200]}"
            for s in sources[:4]
        )

    if not llm_provider.enabled():
        ans = (f"Based on the prior explanation and {len(sources)} retrieved sources, "
               f"the answer to '{question}' depends on the key drivers already identified. "
               f"Audience: {audience}. {audience_directive(audience)}")
        return {"answer": ans, "mode": "template", "tokens_used": 0}

    system = (
        "You are SORA.earth Co-Pilot, answering follow-up questions about an ESG project prediction. "
        + audience_directive(audience)
        + " Cite sources by their [doc_id] when relevant. Keep under 180 words."
    )
    user = (
        f"Prior explanation context:\n{context[:1500]}"
        f"{src_block}\n\nUser question: {question}"
    )
    resp = _chat_completion(
        [{"role": "system", "content": system}, {"role": "user", "content": user}],
        max_tokens=350, temperature=0.4,
    )
    txt = resp.choices[0].message.content.strip()
    usage = getattr(resp, "usage", None)
    tokens = getattr(usage, "total_tokens", 0) if usage else 0
    return {"answer": txt, "mode": "gpt", "tokens_used": tokens}
