"""Co-Pilot API with smart template-based explanations, RAG + Compliance Sentinel."""
import asyncio
import json
import logging
from contextlib import contextmanager
from typing import Any, Dict, List, Optional
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy.exc import SQLAlchemyError

from app.auth import UserInfo, refuse_specialist, require_auth
from app.services import sessions
from app.services.copilot import (
    explain_prediction,
    health as copilot_health,
    answer_qa,
    audience_directive,
    stream_explanation_hf,
    _hf_enabled,
)
from starlette.concurrency import iterate_in_threadpool
from app.services.compliance import check as compliance_check

_PRIVATE = {"Cache-Control": "private, no-store"}


def _private_response(response: Response):
    response.headers.update(_PRIVATE)


router = APIRouter(dependencies=[Depends(_private_response)])
log = logging.getLogger(__name__)

class CopilotRequest(BaseModel):
    probability: float = Field(strict=True, ge=0, le=1, allow_inf_nan=False)
    features: Dict[str, Any]
    shap_values: Optional[List[Dict[str, Any]]] = None
    project: Optional[Dict[str, Any]] = None
    model_version: Optional[str] = "v5"
    session_id: Optional[str] = None
    audience: Optional[str] = "executive"

def _build_rag_query(probability, features):
    parts = []
    for key, label, unit in (
        ("co2_reduction", "CO2 reduction", "t/yr"),
        ("budget", "budget", "USD"),
        ("social_impact", "social impact", ""),
        ("duration_months", "duration", "months"),
        ("co2_per_dollar", "annual CO2 reduction", "t per USD 1,000"),
    ):
        value = features.get(key)
        if type(value) in (float, int):
            parts.append(f"{label} {value} {unit}".rstrip())
    parts.append(f"Scenario assumption {probability:g}")
    return ", ".join(parts)

def _retrieve_sources(query, k=4):
    try:
        from app.services.rag import get_retriever
        hits = get_retriever().search(query, k=k)
        out = []
        for h in hits:
            txt = h["text"]
            excerpt = txt[:240] + ("..." if len(txt) > 240 else "")
            out.append({"id": h["id"], "title": h["title"], "category": h["category"], "score": h["score"], "excerpt": excerpt})
        return out
    except Exception as e:
        log.warning("RAG failed: %s", e)
        return []

#: Fields of the answer that are not the answer's own words.
#:
#: `sources` is the retrieved corpus, quoted rather than written here -- a
#: finding in a seed document would make the badge read FAIL about text the
#: answer did not compose. The rest carry no prose: an id, a mode name, a
#: version, the query built from the numbers, and the verdict this very scan
#: produces.
#: What a verdict on no text at all looks like. One definition, because three
#: copies of it drifted apart once already.
_NO_TEXT_VERDICT = {
    "passed": True, "pii_findings": [], "bias_findings": [],
    "policy_violations": [], "redacted_text": "", "risk_score": 0.0,
    "engine": "regex-v1",
}

_NOT_THE_ANSWERS_WORDS = frozenset({
    "compliance", "sources", "session_id", "explanation_mode",
    "model_version", "rag_query",
})


def _scan_text(base):
    """Every piece of prose the answer carries, as one string.

    Named by exclusion, not by inclusion. The version that listed the fields to
    scan -- `recommendation` and `risks` -- left `executive_summary`, the field
    the page shows first, outside the verdict: measured over 64 inputs, three
    distinct scanned texts and PASS every time, while the detector itself
    caught a planted violation with risk 1.0. A list of what to scan falls
    behind the answer; a list of what to skip does not.
    """
    parts = []

    def collect(value):
        if isinstance(value, str):
            parts.append(value)
        elif isinstance(value, (list, tuple)):
            for item in value:
                collect(item)
        elif isinstance(value, dict):
            for item in value.values():
                collect(item)

    for key, value in (base or {}).items():
        if key in _NOT_THE_ANSWERS_WORDS:
            continue
        collect(value)
    return " ".join(p for p in parts if p).strip()


@contextmanager
def _history():
    try:
        yield
    except sessions.ChatNotFound:
        raise HTTPException(404, "session not found", headers=_PRIVATE) from None
    except SQLAlchemyError:
        # Database exceptions can include bound parameters containing conversations.
        raise HTTPException(503, "Chat history unavailable", headers=_PRIVATE) from None


def _chat_owner(user: UserInfo = Depends(require_auth)) -> UUID:
    refuse_specialist(user)
    return UUID(user.user_id)


def _explain_owner(user: Optional[UserInfo], sid: Optional[str]) -> Optional[UUID]:
    if user is None:
        if sid is not None:
            raise HTTPException(401, "Not authenticated", headers={"WWW-Authenticate": "Bearer"})
        return None
    owner = UUID(user.user_id)
    if sid is not None:
        with _history():
            sessions.check_session(owner, sid)
    return owner


@router.post("/copilot/explain")
def explain(
    payload: CopilotRequest, k: int = Query(4, ge=1, le=8),
    user: Optional[UserInfo] = Depends(refuse_specialist),
):
    owner = _explain_owner(user, payload.session_id)
    base = explain_prediction(probability=payload.probability, features=payload.features, shap_values=payload.shap_values, project=payload.project, model_version=payload.model_version or "v5")
    q = _build_rag_query(payload.probability, payload.features)
    sources = _retrieve_sources(q, k=k)
    if isinstance(base, dict):
        base.pop("session_id", None)
        base["sources"] = sources
        base["rag_query"] = q
        scan_text = _scan_text(base)
        base["compliance"] = compliance_check(scan_text) if scan_text else dict(_NO_TEXT_VERDICT)
        sid = _persist_explain(payload, base, sources, owner)
        if sid:
            base["session_id"] = sid
    return base

@router.get("/copilot/health")
def health():
    h = copilot_health()
    try:
        from app.services.rag import get_retriever
        h["rag"] = {"enabled": True, "docs": get_retriever().collection.count()}
    except Exception as e:
        h["rag"] = {"enabled": False, "error": str(e)}
    h["compliance"] = {"enabled": True, "engine": "regex-v1"}
    return h



_SPEED_MAP = {"fast": 0.015, "normal": 0.035, "slow": 0.08}


@router.post("/copilot/explain/stream")
def explain_stream(
    payload: CopilotRequest, k: int = Query(4, ge=1, le=8), speed: str = Query("normal"),
    user: Optional[UserInfo] = Depends(refuse_specialist),
):
    """Complete any history write before returning the first SSE event."""
    owner = _explain_owner(user, payload.session_id)
    use_hf = False  # HuggingFace removed, always use templates
    # With HF we stream the summary live, so skip the (blocking) enrichment call here.
    base = explain_prediction(
        probability=payload.probability, features=payload.features,
        shap_values=payload.shap_values, project=payload.project,
        model_version=payload.model_version or "v5",
        enrich=not use_hf,
    )
    q = _build_rag_query(payload.probability, payload.features)
    sources = _retrieve_sources(q, k=k)
    scan_text = _scan_text(base) if isinstance(base, dict) else ""
    compliance = compliance_check(scan_text) if scan_text else dict(_NO_TEXT_VERDICT)
    rec = (base.get("recommendation") or "") if isinstance(base, dict) else ""
    if rec and sources:
        cites_text = " ".join(["[" + s.get("id", "?") + "]" for s in sources[:2]])
        rec = rec.rstrip() + " " + cites_text
    exs = (base.get("executive_summary") or "") if isinstance(base, dict) else ""

    async def gen():
        yield "data: " + json.dumps({"type": "meta", "probability": payload.probability, "rag_query": q, "session_id": sid}) + "\n\n"
        if use_hf:
            yield "data: " + json.dumps({"type": "section", "name": "executive_summary"}) + "\n\n"
            try:
                # requests is blocking — iterate the sync HF generator via a threadpool
                # so the event loop stays responsive.
                async for text in iterate_in_threadpool(stream_explanation_hf(
                    base, payload.features, payload.project, payload.probability,
                )):
                    yield "data: " + json.dumps({"type": "token", "value": text}) + "\n\n"
            except Exception as e:
                log.warning("HuggingFace stream failed: %s", e)
                err = f"[Co-Pilot LLM unavailable: {e}]"
                yield "data: " + json.dumps({"type": "token", "value": err}) + "\n\n"
        elif exs:
            yield "data: " + json.dumps({"type": "section", "name": "executive_summary"}) + "\n\n"
            for w in exs.split(" "):
                yield "data: " + json.dumps({"type": "token", "value": w + " "}) + "\n\n"
                await asyncio.sleep(_SPEED_MAP.get(speed, 0.035))
        if rec:
            yield "data: " + json.dumps({"type": "section", "name": "recommendation"}) + "\n\n"
            for w in rec.split(" "):
                yield "data: " + json.dumps({"type": "token", "value": w + " "}) + "\n\n"
                await asyncio.sleep(_SPEED_MAP.get(speed, 0.035))
        yield "data: " + json.dumps({"type": "done", "sources": sources, "compliance": compliance}) + "\n\n"

    sid = _persist_explain(payload, base, sources, owner)
    return StreamingResponse(gen(), media_type="text/event-stream", headers=_PRIVATE)


@router.get("/copilot/sessions")
def sessions_list(limit: int = Query(50, ge=1, le=200), owner: UUID = Depends(_chat_owner)):
    with _history():
        return {"sessions": sessions.list_sessions(owner, limit=limit)}


@router.get("/copilot/sessions/{session_id}")
def sessions_get(session_id: str, owner: UUID = Depends(_chat_owner)):
    with _history():
        return sessions.get_session(owner, session_id)


@router.delete("/copilot/sessions/{session_id}")
def sessions_delete(session_id: str, owner: UUID = Depends(_chat_owner)):
    with _history():
        sessions.delete_session(owner, session_id)
    return {"deleted": True, "id": session_id}


def _persist_explain(payload, base, sources, owner):
    if owner is None:
        return None
    user_summary = (
        f"Scenario p={payload.probability:.2f} "
        f"co2={payload.features.get('co2_reduction','-')} "
        f"budget={payload.features.get('budget','-')}"
    )
    citations = [s["id"] for s in sources if s.get("id")]
    with _history():
        return sessions.append_turn(
            owner, payload.session_id, user_summary, base.get("recommendation") or "", citations,
        )


class QARequest(BaseModel):
    session_id: str
    question: str
    audience: Optional[str] = "executive"
    k: Optional[int] = 4


class QAResponse(BaseModel):
    session_id: str
    answer: str
    sources: List[Dict[str, Any]]
    audience: str
    mode: str
    tokens_used: int
    #: The sentinel's verdict on `answer`. This route returns text a model
    #: generated rather than text assembled from a template, and it was the one
    #: route that ran no check at all -- the guard covered the answers that
    #: cannot go wrong and not the one that can.
    compliance: Dict[str, Any]


@router.post("/copilot/qa", response_model=QAResponse)
def qa(payload: QARequest, owner: UUID = Depends(_chat_owner)):
    with _history():
        sess = sessions.get_session(owner, payload.session_id)
    msgs = sess.get("messages", [])
    last_a = next((m for m in reversed(msgs) if m.get("role") == "assistant"), None)
    context = (last_a or {}).get("content", "")
    sources = _retrieve_sources(payload.question, k=payload.k or 4)
    result = answer_qa(
        question=payload.question,
        context=context,
        sources=sources,
        audience=payload.audience or "executive",
    )
    with _history():
        sessions.append_turn(
            owner, payload.session_id, payload.question, result["answer"],
            [s["id"] for s in sources if s.get("id")],
        )
    answer = result["answer"]
    return QAResponse(
        session_id=payload.session_id,
        answer=answer,
        sources=sources,
        audience=payload.audience or "executive",
        mode=result["mode"],
        tokens_used=result["tokens_used"],
        compliance=compliance_check(answer) if answer else _NO_TEXT_VERDICT,
    )
