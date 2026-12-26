import hashlib
import logging
from bisect import bisect_right
from typing import Annotated, Optional
from typing import List

import uuid

from fastapi import APIRouter, Depends, HTTPException, Request, Query
from fastapi.encoders import jsonable_encoder
from fastapi import Response
from fastapi.responses import StreamingResponse, JSONResponse
from pydantic import BaseModel, Field, ValidationError, WrapValidator
from sqlalchemy import func, text
from sqlalchemy.exc import SQLAlchemyError

from app.auth import UserInfo, optional_auth, require_admin, require_auth
from app import project_audit
from app.project_access import (FORBIDDEN_BODY_KEYS, PILOT, PUBLIC, SAVING_ROLES, is_service_read,
                                project_read_predicate, shared_data_predicate)
from app.security.spreadsheet import neutralize_cell
from app.services.evaluation_store import save_evaluation, EvaluationSourceNotFound, EvaluationOwnerUnavailable

from app.schemas import (
    ComparisonNote,
    ComparisonNoteUpdate,
    EvaluationHistoryPage,
    EvaluationView,
    HistoryCleared,
    HistoryDeleted,
    SavedComparisonView,
    ProjectInput as Project,
    PROJECT_BUDGET_MAX,
    PROJECT_CO2_MAX,
    PROJECT_DURATION_MAX,
    GHGInput,
    MonteCarloHistogram,
    MonteCarloOk,
    MonteCarloUnavailable,
)
from app.country_benchmarks import BENCHMARKS, GLOBAL_AVG, SOURCES
from app import external_data
from app.mlflow_tracking import log_simulation
from app.database import Evaluation, User
from app.map_position import marker_offset

import csv, io, time, math
from datetime import date, datetime, time as datetime_time, timezone


router = APIRouter()

logger = logging.getLogger(__name__)


def _clamp(x, lo=0.0, hi=100.0):
    return max(lo, min(hi, float(x)))


def _macro_esg_from_payload(payload: dict, calculation_context_out=None):
    co2 = float(payload.get("co2_per_capita", 7.5) or 7.5)
    renewable = float(payload.get("renewable_share", 35.0) or 35.0)
    gdp = float(payload.get("gdp_per_capita", 20000) or 20000)
    forest = float(payload.get("forest_area", 30.0) or 30.0)
    industrial = float(payload.get("industrial_share", 25.0) or 25.0)
    energy_intensity = float(payload.get("energy_intensity", 3.0) or 3.0)
    political = float(payload.get("political_stability", 0.5) or 0.5)
    rule = float(payload.get("rule_of_law", 1.0) or 1.0)

    if calculation_context_out is not None:
        from app.services.evaluation_provenance import MACRO_INPUT_UNITS
        effective = {
            "co2_per_capita": co2, "renewable_share": renewable,
            "gdp_per_capita": gdp, "forest_area": forest,
            "industrial_share": industrial, "energy_intensity": energy_intensity,
            "political_stability": political, "rule_of_law": rule,
        }
        calculation_context_out.append({
            "methodology_id": "sora-esg-macro-v1",
            "calculation_kind": "macro_formula",
            "weights": {"environment": 0.4, "social": 0.3, "economic": 0.3},
            # Preserve requested values separately: the existing formula uses
            # defaults for missing/null/zero values. Recording a zero as the
            # effective value would misdescribe the score that actually ran.
            "inputs": [
                {"name": name, "value": payload[name], "unit": MACRO_INPUT_UNITS[name]}
                for name in effective if name in payload
            ],
            "calculation_values": [
                {"name": name, "value": value, "unit": MACRO_INPUT_UNITS[name],
                 "source": "request" if payload.get(name) else "SORA.Earth methodology default",
                 "series": None, "period": None,
                 "retrieved_at": None, "status": "known"}
                for name, value in effective.items()
            ],
        })

    env = (
        35
        + max(0, 20 - co2) * 1.2
        + renewable * 0.45
        + forest * 0.20
        + max(0, 8 - energy_intensity) * 2.5
        - industrial * 0.10
    )
    social = (
        40
        + ((political + 2.5) / 5.0) * 30
        + ((rule + 2.5) / 5.0) * 30
    )
    economic = (
        30
        + 18 * math.log10(max(gdp, 1000) / 5000)  # log diminishing returns: 0@5k, +15@50k, +18@100k
        - industrial * 0.15
        + renewable * 0.10
    )

    env = round(_clamp(env), 2)
    social = round(_clamp(social), 2)
    economic = round(_clamp(economic), 2)
    total = round(0.4 * env + 0.3 * social + 0.3 * economic, 2)

    if total >= 70:
        risk = "Low"
    elif total >= 45:
        risk = "Medium"
    else:
        risk = "High"

    success_probability = round(_clamp(total * 1.15 + 20), 2)
    success_probability_v2 = round(_clamp(total * 1.10 + 18), 2)

    recs = []
    if co2 > 8:
        recs.append(f"Reduce CO2 intensity from {co2:.1f} t/cap toward < 8.0 to improve environmental performance")
    if renewable < 40:
        recs.append(f"Increase renewable energy share from {renewable:.1f}% toward 40%+")
    if rule < 1.0 or political < 0.5:
        recs.append("Strengthen governance stability and rule of law factors to improve social resilience")
    if gdp < 15000:
        recs.append("Low GDP per capita reduces economic readiness; strengthen financing and productivity assumptions")
    if not recs:
        recs.append("Current macro profile is balanced; focus on execution quality and maintaining governance strength")

    return {
        "total_score": total,
        "environment_score": env,
        "social_score": social,
        "economic_score": economic,
        "success_probability": success_probability,
        "success_probability_v2": success_probability_v2,
        "recommendations": recs[:3],
        "risk_level": risk,
        "esg_weights": {"environment": 0.4, "social": 0.3, "economic": 0.3},
    }


#: Every response that carries a caller's own evaluation, saved or not, and
#: every read of project rows. A shared proxy or the browser's disk cache must
#: not hand one account's projects to the next person on the machine.
NO_STORE = {"Cache-Control": "private, no-store"}


_PROJECT_METRICS = ("budget", "co2_reduction", "social_impact", "duration_months")


def _assessment_body(value, handler, *, allow_macro=True, allow_partial=False):
    """Check all submitted spellings before Project can discard extras or supply defaults."""
    from app.services.evaluation_provenance import MACRO_INPUT_UNITS
    from app.validators import normalize_flat_project

    try:
        fields = normalize_flat_project(value)
        macro = any(fields.get(key) is not None for key in MACRO_INPUT_UNITS)
        if not allow_macro and (macro or fields.get("population_density") is not None):
            raise HTTPException(422, "Expected project metrics without macro indicators", headers=NO_STORE)
        supplied = [key in fields for key in _PROJECT_METRICS]
        if not macro and not (any(supplied) if allow_partial else all(supplied)):
            raise HTTPException(422, "Include budget, CO2 reduction, social impact and duration", headers=NO_STORE)
        return handler(fields)
    except ValidationError as error:
        # Never echo the original input, including a rejected project or country name.
        errors = error.errors(include_input=False, include_context=False, include_url=False)
        if any(e["loc"] and e["loc"][0] in ("country", "region") for e in errors):
            from app.countries import COUNTRIES
            raise HTTPException(422, {"supported_countries": sorted(COUNTRIES)}, headers=NO_STORE) from None
        raise HTTPException(422, "Invalid project fields", headers=NO_STORE) from None
    except (ValueError, OverflowError):
        raise HTTPException(422, "Expected a single project with consistent fields", headers=NO_STORE) from None


@router.post("/evaluate", summary="Evaluate a project; with ?save=true, save it as yours")
async def evaluate_project(
    request: Request,
    project: Annotated[Project, WrapValidator(_assessment_body)],
    save: bool = Query(False, description="Save the evaluation under the signed-in account. "
                                          "Specialist and admin only; 401 without a Bearer, "
                                          "403 for analyst and viewer."),
    caller: Optional[UserInfo] = Depends(optional_auth),
    variant_of: Optional[int] = Query(None, gt=0, description="Save a new variant of an evaluation owned by this account; requires save=true."),
):
    """Compute an evaluation, and save it only when asked to by its owner.

    Submit a flat project with its budget, CO2 reduction, social impact and duration.
    Macro assessments use the supplied indicators instead of those four project metrics.

    Two operations on one route, chosen by `save`:

        POST /evaluate             computes and writes nothing. 200, saved=false.
        POST /evaluate?save=true   computes, then writes the evaluation and its
                                   predictions_log row in one transaction under
                                   the caller's account. 201, saved=true, with
                                   the evaluation_id -- only after the commit.

    Anonymous calls used to write both rows with no owner, into the corpus that
    trends, drift and forecasting read. A calculation is now just a
    calculation; a saved one is private (`data_scope = 'pilot'`) and belongs to
    whoever saved it. The owner comes from the verified token. A body naming
    `owner_user_id`, `user_id` or `data_scope` is refused, not ignored.

    No result cache. The process-local LRU this route had returned a cached
    response *before* either write, so a repeated payload was never saved, and
    a cached saved response would hand back somebody else's evaluation_id.

    Nothing from this route feeds the shared channels any more -- the MLflow
    evaluation experiment, the Redis drift observations and the
    evaluations_avg_score counter. Every call is either an unsaved calculation
    or a private save, and neither belongs in a platform-wide figure.
    """
    from app.main import calculate_esg, COUNTRIES, _sanitize_pdf

    # Before any computation: who is asking decides whether this can save.
    if save:
        if caller is None:
            raise HTTPException(status_code=401, detail="Sign in to save an evaluation",
                                headers={"WWW-Authenticate": "Bearer"})
        if caller.role not in SAVING_ROLES:
            raise HTTPException(status_code=403,
                                detail="This role cannot save evaluations")

    if variant_of is not None and not save:
        raise HTTPException(status_code=422, detail="A linked variant requires save=true", headers=NO_STORE)

    raw_payload = await request.json()
    payload = dict(raw_payload) if isinstance(raw_payload, dict) else project.model_dump()
    forbidden = sorted((FORBIDDEN_BODY_KEYS | {"variant_of", "source_evaluation_id", "variant_of_evaluation_id"}).intersection(payload))
    if forbidden:
        raise HTTPException(status_code=422, detail={
            "reason_code": "forbidden_control_fields",
            "fields": forbidden,
            "message": "The owner and scope of a saved evaluation are set by the server.",
        })

    start = time.perf_counter()
    cdata = COUNTRIES.get(
        project.region or "Germany",
        {"region": "Europe", "lat": 50.0, "lon": 10.0},
    )
    region_name = cdata.get("region", "Europe")

    from app.services.evaluation_provenance import MACRO_INPUT_UNITS, build_snapshot

    # Macro fields arrive through the raw body, outside ProjectInput.
    # Check before computing or saving, keeping the original values for provenance.
    invalid_indicators = []
    for key in MACRO_INPUT_UNITS:
        value = payload.get(key)
        if value is None:
            continue
        try:
            valid = type(value) in (int, float, str) and math.isfinite(float(value))
        except (OverflowError, ValueError):
            valid = False
        if not valid:
            invalid_indicators.append(key)
    if invalid_indicators:
        raise HTTPException(status_code=422, detail={
            "reason_code": "invalid_macro_indicators",
            "message": "Macro indicators must be finite numbers, numeric strings or null.",
            "fields": sorted(invalid_indicators),
        }, headers=NO_STORE)

    use_macro = any(payload.get(key) is not None for key in MACRO_INPUT_UNITS)
    # Older clients include population density alongside actual indicators.
    # Density alone used to select a macro estimate made entirely of defaults.
    if not use_macro and payload.get("population_density") is not None:
        raise HTTPException(status_code=422, detail={
            "reason_code": "unsupported_macro_trigger",
            "message": "Population density does not enter the macro formula. Include a supported "
                       "indicator or remove population_density for a project assessment.",
            "supported_indicators": sorted(MACRO_INPUT_UNITS),
        }, headers=NO_STORE)

    # Capture the threshold before any model or context call can trigger a reload.
    from app.main import best_threshold, champion, rf_model

    calculation_context = []
    if use_macro:
        result = _macro_esg_from_payload(payload, calculation_context_out=calculation_context)
        # No model computed this probability: it is a formula over the payload.
        model_version = "formula:macro"
    else:
        # A partially published reload must still follow the unknown-provenance path.
        snapshot_model = champion if champion is not None and champion.model is rf_model else None
        if snapshot_model is not None:
            best_threshold = snapshot_model.best_threshold
        provenance = []
        result = calculate_esg(project, region_name, provenance_out=provenance,
                               calculation_context_out=calculation_context, model_snapshot=snapshot_model)
        model_version = provenance[0] if provenance else "unknown"

    latency_ms = round((time.perf_counter() - start) * 1000, 2)

    try:
        ctx = external_data.get_country_context(project.region or region_name)
        if ctx is not None:
            result["external_context"] = ctx
    except Exception:
        pass

    offset = marker_offset(project.name)
    lat = cdata["lat"] + offset
    lon = cdata["lon"] + offset

    # Capture these from the completed calculation. Previewing a result does
    # not persist this snapshot or reread today's inputs from another service.
    snapshot = build_snapshot(
        project=project,
        region_name=region_name,
        model_identity=model_version,
        calculation=calculation_context[0],
        response_context=result.get("external_context"),
    ) if calculation_context else None

    evaluation_id = None
    if save:
        if snapshot is None:
            raise HTTPException(status_code=503, detail="Calculation provenance could not be recorded", headers=NO_STORE)
        # The evaluation and its prediction log are committed together.
        try:
            evaluation_id = save_evaluation(
                owner_user_id=uuid.UUID(caller.user_id),
                project=project,
                result=result,
                recommendation="; ".join(
                    [_sanitize_pdf(r) for r in result.get("recommendations", [])]),
                region_name=region_name,
                lat=lat,
                lon=lon,
                latency_ms=latency_ms,
                model_version=model_version,
                threshold=best_threshold,
                calculation_provenance=snapshot,
                source_evaluation_id=variant_of,
            )
        except EvaluationOwnerUnavailable:
            raise HTTPException(status_code=401, detail="Account can no longer save evaluations", headers=NO_STORE) from None
        except EvaluationSourceNotFound:
            raise HTTPException(status_code=404, detail="Source evaluation not found or not available", headers=NO_STORE) from None
        except SQLAlchemyError as exc:
            logger.error("evaluation could not be saved: %s", type(exc).__name__)
            raise HTTPException(status_code=503, detail="The evaluation could not be saved",
                                headers={"Retry-After": "5", **NO_STORE}) from None

    result["region"] = region_name
    result["lat"] = lat
    result["lon"] = lon

    country_name = project.region or "Germany"
    bench = BENCHMARKS.get(country_name, GLOBAL_AVG)
    result["country_benchmark"] = {
        "country": country_name if country_name in BENCHMARKS else "Global Average",
        "co2_per_capita": bench["co2_per_capita"],
        "renewable_share": bench["renewable_share"],
        "esg_rank": bench["esg_rank"],
        "hdi": bench["hdi"],
    }

    # Identity captured by this computation, not a later registry/status read.
    result["model_identity"] = model_version
    if snapshot is not None:
        if variant_of is not None:
            snapshot = {**snapshot, "variant_of": {"evaluation_id": variant_of}}
        result["calculation_provenance"] = snapshot
    result["saved"] = evaluation_id is not None
    result["evaluation_id"] = evaluation_id
    if save:
        result["variant_of_evaluation_id"] = variant_of
    return JSONResponse(status_code=201 if save else 200,
                        content=jsonable_encoder(result), headers=NO_STORE)


_EVALUATION_FIELDS = tuple(f for f in EvaluationView.model_fields
                           if f not in ("owner_user_id", "data_scope", "risk_advice_conflict"))

# The old scorer attached this exact sentence to every total below 50.
# Only flag that known contradiction. Never infer risk from a historic score.
_LEGACY_HIGH_RISK_ADVICE = "High risk: focus on CO2 reduction and social impact as priority improvements"


def _risk_advice_conflict(row):
    if (row.risk_level or "").strip().casefold() not in {"low", "med", "medium"}:
        return False
    return any(part.strip() == _LEGACY_HIGH_RISK_ADVICE
               for part in (row.recommendation or "").split(";"))


def _saved_at_utc(row):
    value = row.saved_at_utc
    if value is None:
        return None
    # SQLite drops timezone information when reading the UTC-only column.
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _evaluation_view(row, *, service: bool, include_provenance: bool = True) -> EvaluationView:
    """A row as the API shows it. Ownership only on the administrator's view."""
    fields = {f: getattr(row, f) for f in _EVALUATION_FIELDS}
    if not include_provenance:
        # History pages stay small. Opening one item fetches its immutable
        # provenance through the audited detail route.
        fields.pop("calculation_provenance", None)
    fields["saved_at_utc"] = _saved_at_utc(row)
    if _risk_advice_conflict(row):
        fields["risk_advice_conflict"] = True
    if service:
        fields["owner_user_id"] = str(row.owner_user_id) if row.owner_user_id else None
        fields["data_scope"] = row.data_scope
    return EvaluationView(**fields)


def _newest_first(query):
    # Ties on created_at are broken by id, so a page boundary is not a matter
    # of whichever order the database happened to return equal timestamps in.
    return query.order_by(Evaluation.created_at.desc(), Evaluation.id.desc())


_RISK_FILTER = {
    "LOW": ("low",),
    "MED": ("med", "medium"),
    "MEDIUM": ("med", "medium"),
    "HIGH": ("high",),
}


def _history_date_bound(value: Optional[str], *, end: bool) -> Optional[datetime]:
    """Calendar dates cover a complete UTC day; timestamps are inclusive instants.

    Offset timestamps are normalized to UTC. A timestamp without an offset is
    interpreted as UTC, never as the server's local timezone.
    """
    if value is None:
        return None
    try:
        if len(value) == 10:
            day = date.fromisoformat(value)
            if day.isoformat() != value:
                raise ValueError
            return datetime.combine(day, datetime_time.max if end else datetime_time.min,
                                    tzinfo=timezone.utc)
        if len(value) <= 10 or value[10] not in ("T", " "):
            raise ValueError
        instant = datetime.fromisoformat(value)
        return instant.replace(tzinfo=timezone.utc) if instant.tzinfo is None else instant.astimezone(timezone.utc)
    except (ValueError, OverflowError):
        raise HTTPException(status_code=422, detail="Invalid history date; use YYYY-MM-DD or an ISO timestamp",
                            headers=NO_STORE) from None


@router.get("/history", response_model=EvaluationHistoryPage,
            response_model_exclude_unset=True)
def get_history(
    request: Request,
    response: Response,
    region: Optional[str] = Query(None),
    risk_level: Optional[str] = Query(None),
    date_from: Optional[str] = Query(None),
    date_to: Optional[str] = Query(None),
    min_score: Optional[float] = Query(None, ge=0, le=100),
    max_score: Optional[float] = Query(None, ge=0, le=100),
    limit: int = Query(50, ge=1, le=500),
    offset: int = Query(0, ge=0),
    actor: UserInfo = Depends(require_auth),
):
    """The evaluations the caller may read (app/project_access.py).

    A specialist sees their own saved evaluations; analyst and viewer see the
    shared corpus; an administrator sees everything, and every such read is
    recorded before it is returned. The access rule is part of the query, so
    `total` and the page are computed over the same permitted rows.
    Region searches for a literal, case-insensitive substring.
    """
    from app.main import get_db_sync
    response.headers.update(NO_STORE)
    lower = _history_date_bound(date_from, end=False)
    upper = _history_date_bound(date_to, end=True)
    if lower is not None and upper is not None and lower > upper:
        raise HTTPException(status_code=422, detail="History start date must not follow end date", headers=NO_STORE)
    service = is_service_read(actor)
    db = get_db_sync()
    try:
        q = db.query(Evaluation).filter(project_read_predicate(Evaluation, actor))
        if region:
            q = q.filter(Evaluation.region.icontains(region, autoescape=True))
        if risk_level:
            levels = _RISK_FILTER.get(risk_level.strip().upper())
            if levels is not None:
                q = q.filter(func.lower(Evaluation.risk_level).in_(levels))
            else:
                q = q.filter(Evaluation.risk_level == risk_level)
        # Legacy created_at has no reliable timezone. Do not assign one by
        # guessing: unknown save times remain visible when date filters clear.
        if lower is not None:
            q = q.filter(Evaluation.saved_at_utc >= lower)
        if upper is not None:
            q = q.filter(Evaluation.saved_at_utc <= upper)
        if min_score is not None:
            q = q.filter(Evaluation.total_score >= min_score)
        if max_score is not None:
            q = q.filter(Evaluation.total_score <= max_score)
        total = q.count()
        rows = _newest_first(q).offset(offset).limit(limit).all()
        items = [_evaluation_view(r, service=service, include_provenance=False) for r in rows]
        if service:
            project_audit.record(
                db, actor=actor, request=request, action="list", status_code=200,
                targets=[project_audit.target(project_audit.EVALUATION, r, effect="returned")
                         for r in rows],
                filters={k: v for k, v in {
                    "region": region, "risk_level": risk_level, "date_from": date_from,
                    "date_to": date_to, "min_score": min_score, "max_score": max_score,
                    "limit": limit, "offset": offset}.items() if v is not None},
                returned_count=len(rows), matched_count=total)
            project_audit.commit_or_refuse(db)
        return EvaluationHistoryPage(items=items, total=total, limit=limit, offset=offset)
    finally:
        db.close()


def _missing_evaluation():
    return HTTPException(status_code=404, detail="Evaluation not found", headers=NO_STORE)


def _read_evaluation(db, eval_id, request, actor):
    """Read with ownership in SQL and commit the required service audit."""
    service = is_service_read(actor)
    row = db.query(Evaluation).filter(
        Evaluation.id == eval_id,
        project_read_predicate(Evaluation, actor),
    ).first()
    view = _evaluation_view(row, service=service) if row is not None else None
    private = row is not None and row.data_scope == PILOT
    note = row.comparison_note if private else None
    owned = private and actor.role in SAVING_ROLES and str(row.owner_user_id) == actor.user_id
    if service:
        found = row is not None
        project_audit.record(
            db, actor=actor, request=request, action="detail",
            status_code=200 if found else 404,
            outcome="ok" if found else "not_found",
            targets=[project_audit.target(project_audit.EVALUATION, row, effect="returned")
                     if found else
                     project_audit.target(project_audit.EVALUATION, resource_id=eval_id, effect="not_found")],
            returned_count=int(found), matched_count=int(found))
        project_audit.commit_or_refuse(db)
    if view is None:
        raise _missing_evaluation()
    return view, note, owned


@router.get("/history/{eval_id}", response_model=EvaluationView,
            response_model_exclude_unset=True)
def get_evaluation_by_id(eval_id: int, request: Request, response: Response,
                         actor: UserInfo = Depends(require_auth)):
    """Read a saved assessment or return the same 404 for foreign and missing rows."""
    from app.main import get_db_sync
    response.headers.update(NO_STORE)
    with get_db_sync() as db:
        return _read_evaluation(db, eval_id, request, actor)[0]


def _saved_pdf_response(render, *args, headers, can_edit_note=False):
    from app.services.evaluation_report import UnsupportedPdfCharacters

    try:
        document = render(*args)
    except UnsupportedPdfCharacters as exc:
        # Never echo saved text or attach a download/revision header to an error.
        raise HTTPException(status_code=422, detail={
            "reason_code": "unsupported_pdf_characters",
            "section": exc.section,
            "can_edit_section": exc.section == "conclusion" and can_edit_note,
            "message": "The PDF font cannot display all saved characters. Review the saved text on screen.",
        }, headers=NO_STORE) from None
    return Response(document, media_type="application/pdf", headers=headers)


@router.get("/history/{eval_id}/report.pdf", response_class=Response,
            responses={200: {"content": {"application/pdf": {}}}})
def saved_evaluation_pdf(eval_id: int, request: Request, response: Response,
                         actor: UserInfo = Depends(require_auth)):
    # Reuse the SQL ownership predicate, indistinguishable 404 and mandatory
    # administrator read audit of the detail endpoint before rendering bytes.
    row = get_evaluation_by_id(eval_id, request, response, actor)
    from app.services.evaluation_report import render_saved_evaluation
    return _saved_pdf_response(render_saved_evaluation, row, headers={
        **NO_STORE, "Content-Disposition": f'attachment; filename="SORA_Evaluation_{eval_id}.pdf"',
    })


def _linked_original_id(variant):
    original_id = variant.source_evaluation_id
    if (original_id is None or original_id <= 0 or original_id == variant.id
            or original_id != variant.variant_of_evaluation_id):
        raise _missing_evaluation()
    return original_id


def _comparison_pair(eval_id, request, actor):
    from app.main import get_db_sync

    # Resolve the original from the authorized variant and apply the same
    # access and audit rules to both before returning any part of the pair.
    with get_db_sync() as db:
        variant, note, own_variant = _read_evaluation(db, eval_id, request, actor)
        original, _, own_original = _read_evaluation(db, _linked_original_id(variant), request, actor)
    return original, variant, note, own_variant and own_original


@router.get("/history/{eval_id}/comparison", response_model=SavedComparisonView,
            response_model_exclude_unset=True)
def read_saved_comparison(eval_id: int, request: Request, response: Response,
                          actor: UserInfo = Depends(require_auth)):
    from app.services.evaluation_comparison import comparison_evidence
    response.headers.update(NO_STORE)
    original, variant, note, can_edit = _comparison_pair(eval_id, request, actor)
    return SavedComparisonView(original=original, variant=variant, note=note, can_edit_note=can_edit,
                               evidence=comparison_evidence(original, variant))


@router.put("/history/{eval_id}/comparison-note", response_model=ComparisonNote)
def save_comparison_note(eval_id: int, update: ComparisonNoteUpdate, response: Response,
                         actor: UserInfo = Depends(require_auth)):
    from app.main import get_db_sync
    response.headers.update(NO_STORE)
    if actor.role not in SAVING_ROLES:
        raise HTTPException(status_code=403, detail="This account cannot save conclusions", headers=NO_STORE)
    owner_id = uuid.UUID(actor.user_id)
    try:
        with get_db_sync() as db, db.begin():
            if db.get_bind().dialect.name == "sqlite":
                db.execute(text("BEGIN IMMEDIATE"))
            active = db.query(User.id).filter(User.id == owner_id, User.is_blocked.is_(False),
                                             User.role.in_(SAVING_ROLES)).with_for_update(read=True).first()
            if active is None:
                raise HTTPException(status_code=401, detail="Account can no longer save conclusions", headers=NO_STORE)
            owned = db.query(Evaluation).filter(Evaluation.data_scope == PILOT,
                                               Evaluation.owner_user_id == owner_id)
            variant = owned.filter(Evaluation.id == eval_id).with_for_update().first()
            if variant is None:
                raise _missing_evaluation()
            original = owned.filter(Evaluation.id == _linked_original_id(variant)).with_for_update(read=True).first()
            if original is None:
                raise _missing_evaluation()
            # A duplicate submission is idempotent. A differently edited
            # conclusion cannot overwrite a change made from another tab.
            if variant.comparison_note != update.note:
                if variant.comparison_note != update.previous_note:
                    raise HTTPException(status_code=409, detail="Saved conclusion changed", headers=NO_STORE)
                variant.comparison_note = update.note
    except SQLAlchemyError as exc:
        logger.error("comparison conclusion could not be saved: %s", type(exc).__name__)
        raise HTTPException(status_code=503, detail="Conclusion could not be saved", headers=NO_STORE) from None
    return ComparisonNote(note=update.note)


@router.get("/history/{eval_id}/comparison.pdf", response_class=Response,
            responses={200: {"content": {"application/pdf": {}}}})
def saved_comparison_pdf(eval_id: int, request: Request, response: Response,
                         actor: UserInfo = Depends(require_auth)):
    original, variant, note, can_edit = _comparison_pair(eval_id, request, actor)
    # Check only after both access checks. Compare and render the very same
    # read, so a later write cannot change what goes into this response.
    revision_header = "X-Sora-Comparison-Revision"
    expected = request.headers.getlist(revision_header)
    headers = {**NO_STORE, "Content-Disposition": f'attachment; filename="SORA_Comparison_{eval_id}.pdf"'}
    if expected:
        data = f"{original.id}:{variant.id}:{note or ''}".encode("utf-8")
        revision = hashlib.sha256(data).hexdigest()
        if expected != [revision]:
            raise HTTPException(status_code=409, detail="Reload the saved comparison", headers=NO_STORE)
        headers[revision_header] = revision
        headers["Access-Control-Expose-Headers"] = revision_header
    from app.services.evaluation_report import render_saved_comparison
    return _saved_pdf_response(render_saved_comparison, original, variant, note,
                               headers=headers, can_edit_note=can_edit)


@router.delete("/history/{eval_id}", response_model=HistoryDeleted)
def delete_evaluation(eval_id: int, request: Request, response: Response,
                      actor: UserInfo = Depends(require_admin)):
    """Delete one evaluation, recorded in the same transaction as the DELETE.

    Admin only, and refused before any lookup for everyone else, so a 403 says
    nothing about whether the id exists. The evaluation's predictions_log row is
    left alone: nothing links the two reliably, and deleting log rows that
    merely look alike would delete somebody else's.
    """
    from app.main import get_db_sync
    response.headers.update(NO_STORE)
    db = get_db_sync()
    try:
        deleted = project_audit.delete_evaluation(db, actor=actor, request=request,
                                                  eval_id=eval_id)
        project_audit.commit_or_refuse(db)
    finally:
        db.close()
    if deleted is None:
        raise HTTPException(status_code=404, detail="Evaluation not found", headers=NO_STORE)
    return HistoryDeleted(status="deleted", id=eval_id)


@router.delete("/history", response_model=HistoryCleared)
def clear_history(request: Request, response: Response,
                  actor: UserInfo = Depends(require_admin)):
    """Clear the shared corpus. Saved pilot evaluations are not touched.

    This used to delete every row in the table. With ownership that would
    remove every specialist's work in one call, so the scope is fixed to
    `public` and stated in the response. A pilot evaluation is deleted by id.
    """
    from app.main import get_db_sync
    response.headers.update(NO_STORE)
    db = get_db_sync()
    try:
        count = project_audit.clear_public(db, actor=actor, request=request)
        project_audit.commit_or_refuse(db)
    finally:
        db.close()
    return HistoryCleared(status="cleared", scope=PUBLIC, deleted_count=count)


@router.get("/export/csv")
def export_csv(request: Request, actor: UserInfo = Depends(require_auth)):
    """Every evaluation the caller may read, as CSV -- the same rule as /history.

    The whole permitted history, not the current page's filters. An
    administrator's export names every exported id in the audit, committed
    before the first byte is sent.
    """
    from app.main import get_db_sync

    service = is_service_read(actor)
    db = get_db_sync()
    try:
        rows = _newest_first(
            db.query(Evaluation).filter(project_read_predicate(Evaluation, actor))).all()

        output = io.StringIO()
        w = csv.writer(output)
        w.writerow([
            "ID", "Name", "Budget", "CO2 Reduction", "Social Impact", "Duration (months)",
            "ESG Score", "Environment", "Social", "Economic",
            "Success Probability", "Risk Level", "Region", "Date", "Saved at (UTC)",
        ])
        for r in rows:
            saved_at = _saved_at_utc(r)
            w.writerow([
                r.id, neutralize_cell(r.name or ""), r.budget, r.co2_reduction, r.social_impact,
                r.duration_months, r.total_score, r.environment_score,
                r.social_score, r.economic_score, r.success_probability,
                neutralize_cell(r.risk_level or ""), neutralize_cell(r.region or ""), r.created_at,
                saved_at.isoformat() if saved_at is not None else "",
            ])
        body = output.getvalue().encode()

        if service:
            project_audit.record(
                db, actor=actor, request=request, action="export", status_code=200,
                targets=[project_audit.target(project_audit.EVALUATION, r, effect="returned")
                         for r in rows],
                returned_count=len(rows), matched_count=len(rows))
            project_audit.commit_or_refuse(db)
    finally:
        db.close()

    return StreamingResponse(
        io.BytesIO(body),
        media_type="text/csv",
        headers={"Content-Disposition": "attachment; filename=sora_earth_projects.csv",
                 # Size the decoded file, even if a proxy later compresses it.
                 "X-Sora-CSV-Bytes": str(len(body)),
                 **NO_STORE},
    )


def _shared_telemetry(caller) -> bool:
    """Whether a simulation's summary may go to the shared MLflow experiment.

    Only for an anonymous call. A signed-in caller's what-if, Monte Carlo or
    ranking is a run over their own project, and its baseline score and spread
    are results of that project -- the experiment is shared by the whole
    platform. isinstance, so a handler called directly in a test (where the
    parameter holds the Depends marker) behaves as anonymous.
    """
    return not isinstance(caller, UserInfo)


def _require_project_model(current):
    if current is None or current.model is None or current.scaler is None:
        raise HTTPException(503, "Project model is unavailable", headers=NO_STORE)


def _valid_score(value):
    return not isinstance(value, bool) and isinstance(value, (int, float)) and 0 <= value <= 100


def _check_scenario_result(result):
    """An incomplete or impossible score must not enter a comparison."""
    for key in ("total_score", "environment_score", "social_score", "economic_score", "success_probability"):
        if not _valid_score(result.get(key)):
            raise ValueError("Invalid assessment value")
    if result.get("risk_level") not in ("Low", "Medium", "High"):
        raise ValueError("Invalid risk level")


class _BudgetChange(BaseModel, extra="forbid"):
    delta_budget: float = Field(strict=True, allow_inf_nan=False, gt=-1, description="Fractional budget change, e.g. 0.1 for +10%")


def _metric_project(value, handler):
    if isinstance(value, dict) and ("scenarios" in value or "delta_budget" in value):
        raise HTTPException(422, "Specify changes only in the scenarios list", headers=NO_STORE)
    return _assessment_body(value, handler, allow_macro=False)


MetricProject = Annotated[Project, WrapValidator(_metric_project)]


class _BudgetPlan(BaseModel, extra="forbid"):
    project: MetricProject
    # Bound this request to the same number of scores as the standard sweep.
    scenarios: list[_BudgetChange] = Field(min_length=1, max_length=4)


def _what_if_body(value, handler):
    # Project has defaults. Do not let a failed plan fall through to an empty Project.
    if isinstance(value, dict) and ("scenarios" in value or "project" in value):
        try:
            return _BudgetPlan.model_validate(value)
        except (ValidationError, OverflowError):
            raise HTTPException(422, "Expected one project and 1 to 4 budget changes", headers=NO_STORE) from None
    def flat(fields):
        # The original flat client makes duration optional, unlike an explicit plan.
        if "delta_budget" in fields or not {"budget", "co2_reduction", "social_impact"}.issubset(fields):
            raise ValueError("Invalid sensitivity request")
        return handler(fields)

    return _assessment_body(value, flat, allow_macro=False, allow_partial=True)


def _budget_variants(plan):
    from decimal import Decimal

    inputs = plan.project.model_dump()
    start = Decimal(str(plan.project.budget))
    variants = []
    for change in plan.scenarios:
        amount = start * (1 + Decimal(str(change.delta_budget)))
        try:
            variants.append(Project(**{**inputs, "budget": float(amount)}))
        except (ValidationError, OverflowError):
            raise HTTPException(422, "Scenario budget is outside the project range", headers=NO_STORE) from None
    return variants


@router.post("/what-if")
def what_if(body: Annotated[_BudgetPlan | Project, WrapValidator(_what_if_body)], response: Response,
            caller: Optional[UserInfo] = Depends(optional_auth)):
    """A flat project returns the four standard variations. A project with a scenarios
    list returns those budget scenarios in input order, each relative to the same base.
    An omitted duration on the flat request is disclosed in defaulted_inputs.
    """
    from app.main import COUNTRIES, calculate_esg, champion, model_identity

    response.headers.update(NO_STORE)
    started = time.perf_counter()
    event_id = uuid.uuid4().hex[:12]
    plan = body if isinstance(body, _BudgetPlan) else None
    project = plan.project if plan else body
    if plan:
        variants = [("budget", variant) for variant in _budget_variants(plan)]
    else:
        inputs = project.model_dump()
        scenarios = {
            "budget": min(project.budget * 1.2, PROJECT_BUDGET_MAX),
            "co2_reduction": min(project.co2_reduction + 20, PROJECT_CO2_MAX),
            "social_impact": min(project.social_impact + 2, 10),
            "duration_months": max(project.duration_months - 6, 1),
        }
        variants = [(key, Project(**{**inputs, key: value})) for key, value in scenarios.items()]

    _require_project_model(champion)
    cdata = COUNTRIES.get(project.region or "Germany", {"region": "Europe"})
    wi_region = cdata.get("region", "Europe")
    identity = model_identity(champion.model, champion)

    def score(data):
        try:
            result = calculate_esg(data, wi_region, model_snapshot=champion)
            _check_scenario_result(result)
            if not _valid_score(result["success_probability_v2"]):
                raise ValueError("Invalid secondary probability")
            return result
        except (KeyError, TypeError, ValueError, RuntimeError, ArithmeticError):
            raise HTTPException(503, "Scenario calculation unavailable", headers=NO_STORE) from None

    base = score(project)
    base["model_identity"] = identity
    variations = []
    for field, variant in variants:
        mr = score(variant)
        variations.append({
            "new_value": getattr(variant, field),
            "new_score": mr["total_score"],
            "score_change": round(mr["total_score"] - base["total_score"], 2),
            "new_probability": mr["success_probability"],
            "prob_change": round(mr["success_probability"] - base["success_probability"], 2),
        })
    # One event for the entire sweep. Neither project nor scenario values are logged.
    changes = [v["score_change"] for v in variations]
    if _shared_telemetry(caller):
        log_simulation(
            "what_if",
            metrics={
                "variants": len(variations),
                "baseline_score": base["total_score"],
                "min_score_change": round(min(changes), 2) if changes else None,
                "max_score_change": round(max(changes), 2) if changes else None,
                "duration_ms": round((time.perf_counter() - started) * 1000, 2),
            },
            tags={"event_id": event_id, "region": wi_region,
                  "model_version": identity},
        )
    if plan:
        return {"base": base, "scenarios": [
            {"delta_budget": change.delta_budget, **row}
            for change, row in zip(plan.scenarios, variations, strict=True)
        ]}
    response_data = {"base": base, "variations": dict(zip(scenarios, variations, strict=True))}
    if "duration_months" not in project.model_fields_set:
        response_data["defaulted_inputs"] = {"duration_months": project.duration_months}
    return response_data


@router.post("/ghg-calculate")
def ghg_calculate(data: GHGInput):
    scope1 = round(
        (data.natural_gas_m3 * 2.0 + data.diesel_liters * 2.68 + data.petrol_liters * 2.31)
        / 1000, 2,
    )
    scope2 = round((data.electricity_kwh * 0.4) / 1000, 2)
    scope3 = round(
        (data.flights_km * 0.255 + data.waste_kg * 0.5) / 1000, 2
    )
    total = round(scope1 + scope2 + scope3, 2)
    breakdown = {
        "electricity": round(data.electricity_kwh * 0.4 / 1000, 3),
        "natural_gas": round(data.natural_gas_m3 * 2.0 / 1000, 3),
        "diesel": round(data.diesel_liters * 2.68 / 1000, 3),
        "petrol": round(data.petrol_liters * 2.31 / 1000, 3),
        "flights": round(data.flights_km * 0.255 / 1000, 3),
        "waste": round(data.waste_kg * 0.5 / 1000, 3),
    }
    if total < 5:
        rating, tip = "Excellent", "Your carbon footprint is well below average."
    elif total < 15:
        rating, tip = "Good", "Consider switching to renewable energy."
    elif total < 30:
        rating, tip = "Average", "Significant improvements possible."
    else:
        rating, tip = "High", "Urgent action needed."
    return {
        "total_tons_co2": total, "scope1": scope1, "scope2": scope2, "scope3": scope3,
        "breakdown": breakdown, "rating": rating, "tip": tip,
    }


@router.get("/trends")
def trends():
    """One point per evaluation in the shared corpus.

    Per evaluation, not an aggregate, so a saved pilot evaluation would appear
    here as its own score, probability and date. Public rows only, for every
    caller: this route takes no account into consideration at all.
    """
    from app.main import get_db_sync

    db = get_db_sync()
    try:
        rows = (db.query(Evaluation).filter(shared_data_predicate(Evaluation))
                .order_by(Evaluation.created_at.asc(), Evaluation.id.asc()).all())
    finally:
        db.close()
    return [
        {
            "score": r.total_score,
            "prob": r.success_probability,
            "date": str(r.created_at)[:16].replace("T", " "),
        }
        for r in rows
    ]


@router.get("/regions")
def regions():
    from app.main import REGIONAL_FACTORS
    return list(REGIONAL_FACTORS.keys())


@router.get("/countries")
def countries_list():
    from app.main import COUNTRIES
    return {k: v["region"] for k, v in COUNTRIES.items()}


def _report_project(value, handler):
    # Only the preview API supports the legacy single-project envelope.
    if isinstance(value, dict) and set(value) == {"project"}:
        value = value["project"]
    return _assessment_body(value, handler, allow_macro=False)


@router.post("/report/pdf", response_class=Response, responses={
    200: {"content": {"application/pdf": {"schema": {"type": "string", "format": "binary"}}}},
})
def generate_pdf_report(project: Annotated[Project, WrapValidator(_report_project)]):
    """Preview a new assessment. For a saved decision use /history/{id}/report.pdf."""
    import app.main as m
    from app.api.predict import _base_probabilities, _blend
    from app.services.pdf_report import render_project_preview, UnsupportedPreviewText

    current, network = m.champion, m.nn_model
    _require_project_model(current)

    country = m.COUNTRIES.get(project.region or "Germany", {})
    region = country.get("region", "Europe")
    context, identity = [], []
    esg = m.calculate_esg(project, region, model_snapshot=current, provenance_out=identity,
                          calculation_context_out=context)
    if not 0 <= esg["success_probability"] <= 100:
        raise HTTPException(503, "Invalid project estimate", headers=NO_STORE)

    # Keep the optional stacking comparison separate from the card's estimate and risk.
    average = None
    if network is not None:
        features = m.make_features(project, feature_scaler=current.scaler)
        probabilities = _base_probabilities(current.model, m.xgb_model, network, features,
                                            m.make_features_xgb(project))
        if not all(0 <= value <= 1 for value in probabilities.values()):
            raise HTTPException(503, "Invalid model comparison", headers=NO_STORE)
        average = _blend(probabilities) * 100

    try:
        document = render_project_preview(project, esg, context[0], identity[0], average)
    except UnsupportedPreviewText:
        raise HTTPException(422, "Project text cannot be displayed in the report", headers=NO_STORE) from None
    return Response(document, media_type="application/pdf", headers={
        **NO_STORE, "Content-Disposition": 'attachment; filename="SORA_Earth_Project_Report.pdf"',
    })


def _ranking_project(value, handler):
    return _assessment_body(value, handler, allow_macro=False, allow_partial=True)


@router.post("/evaluate/ranking")
def evaluate_ranking(project: Annotated[Project, WrapValidator(_ranking_project)], response: Response,
                     caller: Optional[UserInfo] = Depends(optional_auth)):
    """Rank one project across countries. Short requests disclose all defaulted metrics."""
    from app.main import COUNTRIES, calculate_esg, champion, model_identity

    response.headers.update(NO_STORE)
    _require_project_model(champion)
    started = time.perf_counter()
    event_id = uuid.uuid4().hex[:12]
    out = []
    for country, cdata in COUNTRIES.items():
        try:
            mod = project.model_copy(update={"region": country})
        except Exception:
            mod = project.copy(update={"region": country})
        try:
            r = calculate_esg(mod, cdata.get("region", "Europe"), model_snapshot=champion)
            _check_scenario_result(r)
            out.append({
                "country": country,
                "region": cdata.get("region"),
                "total_score": r["total_score"],
                "environment_score": r["environment_score"],
                "social_score": r["social_score"],
                "economic_score": r["economic_score"],
                "success_probability": r["success_probability"],
                "risk_level": r["risk_level"],
            })
        except Exception:
            # A failed country still counts as attempted. Keep internal
            # diagnostics out of the public, per-country response.
            out.append({"country": country, "error": "Score unavailable"})
    out.sort(key=lambda x: x.get("total_score", -1), reverse=True)

    # The third sweep, and the one the issue did not name (#258): twenty-seven
    # countries, so twenty-seven evaluations logged for one request. Found by
    # enumerating `calculate_esg`'s callers rather than by working from the
    # list in the issue.
    scored = [row["total_score"] for row in out if "total_score" in row]
    if _shared_telemetry(caller):
        log_simulation(
            "country_ranking",
            metrics={
                "countries": len(out),
                "succeeded": len(scored),
                "failed": len(out) - len(scored),
                "max_score": round(max(scored), 2) if scored else None,
                "min_score": round(min(scored), 2) if scored else None,
                "duration_ms": round((time.perf_counter() - started) * 1000, 2),
            },
            tags={
                "event_id": event_id,
                "model_version": model_identity(champion.model, champion),
                "partial_sample": "true" if len(scored) != len(out) else "false",
            },
        )
    result = {"count": len(out), "ranking": out}
    defaults = {k: getattr(project, k) for k in _PROJECT_METRICS if k not in project.model_fields_set}
    if defaults:
        result["defaulted_inputs"] = defaults
    return result


class _MCRequest(BaseModel):
    project_name: str = "Project"
    category: str | None = Project.model_fields["category"].default
    region: str = Project.model_fields["region"].default
    budget_usd: float
    co2_reduction_tons_per_year: float
    social_impact_score: float
    project_duration_months: int
    n: int = 500
    noise: float = 0.15


def _simulation_body(value, handler):
    # The simulation accepts the assessment spellings but retains its own
    # per-draw clamps and sampling controls.
    def parse(fields):
        if any(isinstance(fields.get(key), bool) for key in ("n", "noise")):
            raise ValueError("Invalid simulation controls")
        for key in _PROJECT_METRICS:
            fields[Project.model_fields[key].alias] = fields[key]
        if "name" in fields:
            fields["project_name"] = fields["name"]
        request = handler(fields)
        if not math.isfinite(request.noise):
            raise ValueError("Invalid noise")
        Project.validate_country(request.region)
        return request

    return _assessment_body(value, parse, allow_macro=False)


def _region_name(region: str) -> str:
    """The continent a country belongs to, or Europe.

    A seam, like `_simulate_once` below: it hides an `app.main` import that
    otherwise happens inside the request.
    """
    from app.main import COUNTRIES

    meta = COUNTRIES.get(region, {"region": "Europe"})
    return meta.get("region", "Europe") if isinstance(meta, dict) else "Europe"


def _clamped_sample(req: "_MCRequest", jitter) -> dict:
    """One jittered sample, held inside the range `calculate_esg` accepts.

    Pure, and imports nothing: the clamps are the part worth testing on their
    own, and a test of them should not have to stand up the application. They
    are also the reason invalid input is not a 422 here -- a negative budget or
    a social score of 400 is clamped rather than rejected, so it never becomes
    one exception per sample.

    Use the assessment ceilings when jitter would exceed them. Keep
    zero and small positive draws. Only negative legacy values need the
    old fallback of one for carbon and social impact.
    """
    def bounded(value, ceiling):
        return min(ceiling, value) if value >= 0 else 1.0

    return {
        "project_name": req.project_name,
        "category": req.category,
        "region": req.region,
        "budget_usd": min(PROJECT_BUDGET_MAX, max(1000.0, jitter(req.budget_usd))),
        "co2_reduction_tons_per_year": bounded(jitter(req.co2_reduction_tons_per_year), PROJECT_CO2_MAX),
        "social_impact_score": bounded(jitter(req.social_impact_score), 10.0),
        "project_duration_months": min(PROJECT_DURATION_MAX, max(1, round(jitter(req.project_duration_months)))),
    }


def _simulate_once(req: "_MCRequest", region_name: str, jitter) -> float:
    """Score one jittered sample of the request.

    A seam: extracted so a test can replace the computation without importing
    `app.main`, which pulls in the whole application and, through
    `app.mlflow_tracking`, a network call with no timeout (issue 243). Before
    this, every test of this endpoint paid that import -- a targeted run of
    eight cases took four minutes and told us nothing about the contract.
    """
    from app.main import calculate_esg_score

    return calculate_esg_score(Project(**_clamped_sample(req, jitter)), region_name)


@router.post(
    "/evaluate/monte-carlo",
    response_model=MonteCarloOk,
    responses={503: {"model": MonteCarloUnavailable, "description": "No simulation produced a score."}},
    summary="Distribution of the ESG score under input noise",
)
async def evaluate_monte_carlo(req: Annotated[_MCRequest, WrapValidator(_simulation_body)],
                              response: Response, caller: Optional[UserInfo] = Depends(optional_auth)):
    """Run N simulations with triangular noise on inputs, return distribution stats.

    Two things this contract fixes (docs/API_CONTRACT_ROADMAP.md). "Every
    simulation raised" used to be a 200 carrying `{"error": ...}`, so a caller
    reading `mean` got `undefined`; it is now a 503. And `n` counted successful
    runs while reading as the number requested -- `requested` is stated beside
    it, so a distribution built from a fraction of the sample says so.
    """
    import random, statistics, uuid
    response.headers.update(NO_STORE)
    started = time.perf_counter()
    event_id = uuid.uuid4().hex[:12]
    rname = _region_name(req.region)
    n = max(50, min(int(req.n), 5000))
    noise = max(0.01, min(float(req.noise), 0.5))
    scores = []
    _failed = 0
    _first_failure = None
    rng = random.Random(42)
    for _ in range(n):
        def jit(v):
            lo = v * (1 - noise); hi = v * (1 + noise)
            return rng.triangular(lo, hi, v)
        try:
            score = _simulate_once(req, rname, jit)
            if not _valid_score(score):
                raise ValueError("Invalid simulation score")
            scores.append(score)
        except Exception as exc:  # noqa: PERF203 - one bad sample must not end the run
            if _first_failure is None:
                _first_failure = exc
            _failed += 1
            continue
    if not scores:
        # Logged rather than returned: the caller gets a machine-readable
        # reason, and whatever the ESG calculation raised stays server-side.
        # One aggregated line, not one per sample: a thousand failed
        # simulations must not write a thousand tracebacks. The type is enough
        # to find it; the text stays out of the response.
        logger.warning(
            "monte-carlo %s: all %d simulations raised; first failure was %s",
            event_id, n, type(_first_failure).__name__,
        )
        # One event for the failed sweep too. The alternative the issue names
        # -- an explicit counter and no event -- would leave the experiment
        # unable to distinguish "nobody asked" from "everything raised".
        if _shared_telemetry(caller):
            log_simulation(
                "monte_carlo",
                metrics={
                    "requested": n, "succeeded": 0, "failed": _failed,
                    "duration_ms": round((time.perf_counter() - started) * 1000, 2),
                },
                tags={
                    "event_id": event_id, "region": rname, "outcome": "no_successful_runs",
                    "scoring_method": "project_formula", "partial_sample": "true",
                },
            )
        return JSONResponse(
            status_code=503,
            headers=NO_STORE,
            content=MonteCarloUnavailable(
                status="unavailable", requested=n, n=0, failed=_failed,
                reason_code="no_successful_runs",
            ).model_dump(),
        )
    scores.sort()
    def pct(p):
        if not scores: return 0.0
        k = (len(scores) - 1) * p / 100
        f = int(k); c = min(f + 1, len(scores) - 1)
        return round(scores[f] + (scores[c] - scores[f]) * (k - f), 2)
    lo, hi = min(scores), max(scores)
    nbins = 20
    width = max((hi - lo) / nbins, 0.01)
    bins = [0] * nbins
    edges = [round(lo + i * width, 2) for i in range(nbins + 1)]
    # Use the exact cutoffs published to the chart. Each internal boundary
    # belongs to the bin on its right, and the final bin includes the maximum.
    cutoffs = edges[1:-1]
    for score in scores:
        bins[bisect_right(cutoffs, score)] += 1
    if _failed:
        logger.warning(
            "monte-carlo %s: %d of %d simulations raised; first failure was %s",
            event_id, _failed, n, type(_first_failure).__name__,
        )

    # **One** event for the whole sweep (#258). Each sample used to log its own
    # evaluation through `calculate_esg`, so the default `n = 500` wrote five
    # hundred MLflow runs for one request -- measured, and 444 of them landed
    # on production from two probe calls on 2026-09-06. None of them was an
    # evaluation anyone asked for.
    #
    # `event_id` also appears in the warnings above, so a log line and its run
    # can be joined. No part of the request payload is included: an aggregate
    # is a summary, and the project name is the caller's text.
    if _shared_telemetry(caller):
        log_simulation(
            "monte_carlo",
            metrics={
                "requested": n,
                "succeeded": len(scores),
                "failed": _failed,
                "mean": round(statistics.mean(scores), 2),
                "stdev": round(statistics.pstdev(scores), 2),
                "p05": pct(5),
                "p50": pct(50),
                "p95": pct(95),
                "duration_ms": round((time.perf_counter() - started) * 1000, 2),
            },
            tags={
                "event_id": event_id,
                "region": rname,
                "scoring_method": "project_formula",
                "partial_sample": "true" if _failed else "false",
            },
        )
    return MonteCarloOk(
        status="ok",
        requested=n,
        n=len(scores),
        failed=_failed,
        mean=round(statistics.mean(scores), 2),
        stdev=round(statistics.pstdev(scores), 2),
        min=round(lo, 2),
        max=round(hi, 2),
        p10=pct(10),
        p50=pct(50),
        p90=pct(90),
        histogram=MonteCarloHistogram(edges=edges, counts=bins),
        reason_code="partial_sample" if _failed else None,
    )
