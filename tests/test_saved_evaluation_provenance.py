"""A saved ESG score carries the evidence needed to inspect that exact run."""
from datetime import datetime
from io import BytesIO
from types import SimpleNamespace
import re
import uuid

from fastapi import HTTPException
from pypdf import PdfReader
import pytest
import sqlalchemy as sa
from sqlalchemy.orm import sessionmaker

from app import database, external_data, project_audit
from app.database import Base, Evaluation, PredictionLog
from app.services import evaluation_store
from tests._auth_tokens import bearer
from tests.postgres_scratch import _migrate, empty_scratch_database, requires_postgres


PROJECT = {
    "name": "Provenance solar",
    "budget": 250000,
    "co2_reduction": 210,
    "social_impact": 8,
    "duration_months": 24,
    "category": "Solar Energy",
    "region": "Germany",
}


def _save(client, account, monkeypatch, payload=None):
    monkeypatch.setattr(external_data, "get_country_context", lambda _country: {
        "country": "Germany",
        "indicators": {"gdp_per_capita": 56000},
        "indicator_sources": {"gdp_per_capita": "world_bank"},
        "indicator_periods": {"gdp_per_capita": "2024"},
    })
    response = client.post(
        "/api/v1/evaluate?save=true",
        json=payload or PROJECT,
        headers=bearer(account.username),
    )
    assert response.status_code == 201, response.text
    return response.json()["evaluation_id"]


def _detail(client, account, evaluation_id):
    response = client.get(f"/api/v1/history/{evaluation_id}", headers=bearer(account.username))
    assert response.status_code == 200, response.text
    return response.json()


def _pdf_text(response):
    assert response.status_code == 200, response.text
    return "\n".join(page.extract_text() for page in PdfReader(BytesIO(response.content)).pages)


def test_persistence_and_detail_keep_the_exact_standard_inputs_and_sources(client, make_account, monkeypatch):
    owner = make_account(prefix="prov-standard")
    evaluation_id = _save(client, owner, monkeypatch)

    detail = _detail(client, owner, evaluation_id)
    snapshot = detail["calculation_provenance"]
    assert snapshot["schema_version"] == 1
    assert snapshot["methodology"]["id"] == "sora-esg-project-v1"
    assert snapshot["location"] == {"country": "Germany", "region": "Europe", "benchmark_country": "Germany"}
    assert {i["name"]: i["value"] for i in snapshot["inputs"]}["budget"] == 250000
    values = {i["name"]: i for i in snapshot["calculation_values"]}
    assert values["co2_per_capita"] == {
        "name": "co2_per_capita", "value": 6.9,
        "unit": "tCO2e/person/year", "source": "World Bank",
        "series": "EN.GHG.CO2.PC.CE.AR5", "period": 2024,
        "retrieved_at": "2026-09-29", "status": "known",
    }
    assert snapshot["response_context"]["used_in_score"] is False
    with database.SessionLocal() as session:
        stored = session.get(Evaluation, evaluation_id).calculation_provenance
    assert stored == snapshot


def test_evaluate_macro_records_effective_formula_values_and_no_model(client, make_account, monkeypatch):
    owner = make_account(prefix="prov-macro")
    evaluation_id = _save(client, owner, monkeypatch, {**PROJECT, "renewable_share": 55})

    snapshot = _detail(client, owner, evaluation_id)["calculation_provenance"]
    assert snapshot["methodology"]["id"] == "sora-esg-macro-v1"
    assert snapshot["model"]["status"] == "not_applicable"
    assert snapshot["model"]["identity"] is None
    values = {i["name"]: i for i in snapshot["calculation_values"]}
    assert values["renewable_share"]["value"] == 55
    assert values["renewable_share"]["source"] == "request"
    assert values["co2_per_capita"]["value"] == 7.5


def test_immutable_detail_and_pdf_do_not_read_changed_benchmarks(client, make_account, monkeypatch):
    from app import country_benchmarks

    # The sentinel 999 also occurs in legitimate timestamps.
    monkeypatch.setattr(evaluation_store, "datetime", SimpleNamespace(
        now=lambda tz: datetime(2026, 12, 20, 19, 39, 59, 999837, tzinfo=tz),
    ))
    owner = make_account(prefix="prov-immutable")
    evaluation_id = _save(client, owner, monkeypatch)
    before = _detail(client, owner, evaluation_id)["calculation_provenance"]
    monkeypatch.setitem(country_benchmarks.BENCHMARKS["Germany"], "co2_per_capita", 999)
    monkeypatch.setitem(country_benchmarks.SOURCES["co2_per_capita"], "source", "Changed later")
    monkeypatch.setitem(country_benchmarks.SOURCES["co2_per_capita"], "series", "OTHER.SERIES")

    after = _detail(client, owner, evaluation_id)["calculation_provenance"]
    assert after == before
    pdf = client.get(
        f"/api/v1/history/{evaluation_id}/report.pdf", headers=bearer(owner.username)
    )
    text = _pdf_text(pdf)
    assert "Methodology: sora-esg-project-v1" in text
    assert "Retrieved 2026-09-29" in text
    normalized = " ".join(text.split())
    assert "Series EN.GHG.CO2.PC.CE.AR5" in normalized
    assert "Series NY.GDP.PCAP.CD" in normalized
    assert "Series HDI" in normalized
    assert "Series EG.ELC.RNEW.ZS" in normalized
    assert "OTHER.SERIES" not in normalized
    assert "Changed later" not in text
    assert re.findall(r"\bco2_per_capita:\s*([^;\s]+)", normalized) == ["6.9"]


def test_legacy_detail_and_pdf_say_provenance_was_not_recorded(client, make_account):
    owner = make_account(prefix="prov-legacy")
    with database.SessionLocal() as session:
        row = Evaluation(
            name="Legacy", budget=1, owner_user_id=owner.id, data_scope="pilot",
            calculation_provenance=None,
        )
        session.add(row)
        session.commit()
        evaluation_id = row.id

    assert _detail(client, owner, evaluation_id)["calculation_provenance"] is None
    response = client.get(
        f"/api/v1/history/{evaluation_id}/report.pdf", headers=bearer(owner.username)
    )
    assert "Not recorded for this legacy evaluation" in _pdf_text(response)


def test_atomic_save_rolls_back_evaluation_and_log_when_snapshot_cannot_serialize(tmp_path):
    engine = sa.create_engine(f"sqlite:///{tmp_path / 'atomic.db'}")
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine)
    project = SimpleNamespace(**PROJECT)
    result = {
        "total_score": 60, "environment_score": 60, "social_score": 60,
        "economic_score": 60, "success_probability": 70, "risk_level": "Medium",
    }
    owner_id = uuid.uuid4()
    with Session.begin() as session:
        session.add(database.User(id=owner_id, username="atomic-owner", password_hash="$argon2id$synthetic-not-for-login", role="specialist", is_blocked=False))
    snapshot = {"schema_version": 1, "cannot_encode": object()}
    with pytest.raises((TypeError, sa.exc.StatementError)):
        evaluation_store.save_evaluation(
            owner_user_id=owner_id, project=project, result=result,
            recommendation="r", region_name="Europe", lat=50, lon=10,
            latency_ms=1, model_version="unknown", threshold=0.5,
            calculation_provenance=snapshot, session_factory=Session,
        )
    with Session() as session:
        assert session.query(Evaluation).count() == 0
        assert session.query(PredictionLog).count() == 0
    engine.dispose()


def test_ownership_and_mandatory_admin_audit_do_not_leak_provenance(client, make_account, monkeypatch):
    owner = make_account(prefix="prov-owner")
    stranger = make_account(prefix="prov-stranger")
    admin = make_account(prefix="prov-admin", role="admin")
    evaluation_id = _save(client, owner, monkeypatch)
    secret = "sora-esg-project-v1"

    for suffix in ("", "/report.pdf"):
        foreign = client.get(
            f"/api/v1/history/{evaluation_id}{suffix}", headers=bearer(stranger.username)
        )
        assert foreign.status_code == 404
        assert secret not in foreign.text

    def refuse(_session):
        raise HTTPException(status_code=503, detail="Audit unavailable")

    monkeypatch.setattr(project_audit, "commit_or_refuse", refuse)
    for suffix in ("", "/report.pdf"):
        audited = client.get(
            f"/api/v1/history/{evaluation_id}{suffix}", headers=bearer(admin.username)
        )
        assert audited.status_code == 503
        assert secret not in audited.text


@requires_postgres
def test_migration_preserves_a_populated_legacy_row_and_fresh_database_has_jsonb():
    with empty_scratch_database() as url:
        _migrate(url, "ab38fbd20f71")
        engine = sa.create_engine(url)
        with engine.begin() as conn:
            conn.execute(sa.text(
                "INSERT INTO evaluations (id, name, budget, data_scope) "
                "VALUES (901, 'before provenance', 1, 'public')"
            ))
        engine.dispose()
        _migrate(url, "head")
        engine = sa.create_engine(url)
        try:
            with engine.connect() as conn:
                row = conn.execute(sa.text(
                    "SELECT name, calculation_provenance FROM evaluations WHERE id = 901"
                )).one()
            column = next(c for c in sa.inspect(engine).get_columns("evaluations")
                          if c["name"] == "calculation_provenance")
            assert tuple(row) == ("before provenance", None)
            assert str(column["type"]) == "JSONB"
            assert column["nullable"] is True
        finally:
            engine.dispose()


@pytest.mark.parametrize("supplied,expected_source", [
    ({}, "SORA.Earth methodology default"),
    ({"co2_per_capita": 0}, "SORA.Earth methodology default"),
    ({"co2_per_capita": 3.2}, "request"),
])
def test_macro_provenance_distinguishes_defaults_from_supplied_values(supplied, expected_source):
    from app.api.evaluate import _macro_esg_from_payload
    context = []
    _macro_esg_from_payload(supplied, calculation_context_out=context)
    values = {item["name"]: item for item in context[0]["calculation_values"]}
    assert values["co2_per_capita"]["source"] == expected_source
    assert values["co2_per_capita"]["value"] == (3.2 if supplied.get("co2_per_capita") else 7.5)


def test_saved_macro_keeps_the_requested_zero_separate_from_effective_default(client, make_account, monkeypatch):
    owner = make_account(prefix="prov-macro-zero")
    evaluation_id = _save(client, owner, monkeypatch, {**PROJECT, "co2_per_capita": 0})
    snapshot = _detail(client, owner, evaluation_id)["calculation_provenance"]
    inputs = {item["name"]: item for item in snapshot["inputs"]}
    effective = {item["name"]: item for item in snapshot["calculation_values"]}
    assert inputs["co2_per_capita"]["value"] == 0
    assert effective["co2_per_capita"]["value"] == 7.5
    assert effective["co2_per_capita"]["source"] == "SORA.Earth methodology default"

    pdf = client.get(
        f"/api/v1/history/{evaluation_id}/report.pdf", headers=bearer(owner.username)
    )
    text = " ".join(_pdf_text(pdf).split())
    assert "co2_per_capita: 0 tCO2e/person/year" in text
    assert "co2_per_capita: 7.5 tCO2e/person/year" in text
    assert "Default applied (submitted: 0 tCO2e/person/year)" in text
    assert "Default applied (input omitted)" in text
    assert "Series " not in text


def test_duration_adjustment_and_benchmark_location_are_part_of_saved_evidence(client, make_account, monkeypatch):
    owner = make_account(prefix="prov-duration")
    evaluation_id = _save(client, owner, monkeypatch, {**PROJECT, "duration_months": 60})
    snapshot = _detail(client, owner, evaluation_id)["calculation_provenance"]
    assert snapshot["location"]["benchmark_country"] == "Germany"
    values = {item["name"]: item for item in snapshot["calculation_values"]}
    assert values["regional_factors"]["value"] == {
        "env_mult": 1.1, "soc_mult": 1.05, "eco_mult": 1.0,
    }
    assert values["duration_factor"]["value"] == 0.9
    assert values["duration_factor"]["source"] == "SORA.Earth methodology"


@pytest.mark.parametrize("status,identity,expected", [
    ("confirmed", "seed:historical-seed", "Bundled seed model: seed:historical-seed"),
    ("confirmed", "active:historical-run", "Activated model: active:historical-run"),
    ("not_applicable", None, "Not used (formula-based probability)"),
    ("unknown", None, "Not recorded for this calculation"),
    ("confirmed", 42, "Not recorded for this calculation"),
    ("confirmed", {"untrusted":"identity"}, "Not recorded for this calculation"),
])
def test_saved_pdf_names_its_own_probability_model(status, identity, expected):
    from app.services.evaluation_report import render_saved_evaluation
    row = SimpleNamespace(**{key: None for key in (
        "saved_at_utc", "created_at", "name", "budget", "co2_reduction", "social_impact",
        "duration_months", "region", "total_score", "environment_score", "social_score",
        "economic_score", "risk_level", "success_probability", "recommendation")})
    row.id = 23
    row.calculation_provenance = {"schema_version": 1, "model": {"status": status, "identity": identity}}
    pdf = render_saved_evaluation(row)
    text = "\n".join(page.extract_text() for page in PdfReader(BytesIO(pdf)).pages)
    assert "Model used for probability: " + expected in text
    if status == "not_applicable":
        assert "Formula-based success probability (%)" in text
        assert "unvalidated estimate" in " ".join(text.split())
    assert "independently of the current model registry" in text
    assert "does not validate predictive accuracy" in " ".join(text.split())


@pytest.mark.parametrize("model,inputs,reason", [
    (None, None, "submitted inputs not recorded"),
    ("invalid", [None], "submitted inputs not recorded"),
    ({"identity": "seed:unverified"}, [{"name": []}], "submitted inputs not recorded"),
    ({"identity": "active:unverified", "status": "incomplete"}, [{"name": "co2_per_capita"}],
     "submitted value not recorded"),
])
def test_saved_pdf_does_not_infer_missing_model_or_submitted_inputs(model, inputs, reason):
    from app.services.evaluation_report import render_saved_evaluation

    row = SimpleNamespace(**{key: None for key in (
        "saved_at_utc", "created_at", "name", "budget", "co2_reduction", "social_impact",
        "duration_months", "region", "total_score", "environment_score", "social_score",
        "economic_score", "risk_level", "success_probability", "recommendation")})
    row.id = 23
    row.name = "Original assessment"
    row.calculation_provenance = {
        "schema_version": 1, "model": model, "inputs": inputs,
        "calculation_values": [None, {"name": "co2_per_capita", "value": 7.5, "source": "SORA.Earth methodology default"}],
    }
    pdf = render_saved_evaluation(row)
    text = " ".join(" ".join(page.extract_text() for page in PdfReader(BytesIO(pdf)).pages).split())
    assert "Original assessment" in text
    assert "Model used for probability: Not recorded for this calculation" in text
    assert "unverified" not in text and "This identity was recorded" not in text
    assert "Country: Not recorded" in text and "Benchmark country: Not recorded" in text
    if reason == "submitted inputs not recorded":
        assert "Stored inputs Not recorded" in text
    assert f"Default applied ({reason})" in text
    assert "input omitted" not in text and "input empty" not in text


def test_unsaved_calculation_returns_its_captured_identity_not_registry(client, monkeypatch):
    import app.main as main
    from app.ml import routes
    original = main.calculate_esg
    def calculate(*args, **kwargs):
        answer = original(*args, **kwargs)
        kwargs["provenance_out"][:] = ["seed:captured-by-calculation"]
        return answer
    def registry_must_not_be_read():
        raise AssertionError("registry does not describe this calculation")
    monkeypatch.setattr(main, "calculate_esg", calculate)
    monkeypatch.setattr(routes, "get_version", registry_must_not_be_read)
    monkeypatch.setattr(external_data, "get_country_context", lambda _: None)
    response = client.post("/api/v1/evaluate", json=PROJECT)
    assert response.status_code == 200
    body = response.json()
    assert body["model_identity"] == "seed:captured-by-calculation"
    assert body["saved"] is False
    snapshot = body["calculation_provenance"]
    assert snapshot["model"]["identity"] == body["model_identity"]
    benchmark = next(item for item in snapshot["calculation_values"] if item["name"] == "co2_per_capita")
    assert (benchmark["source"], benchmark["period"], benchmark["retrieved_at"]) == ("World Bank", 2024, "2026-09-29")


def test_preview_shows_requested_zero_and_effective_default_without_writing(client, make_account, monkeypatch):
    owner = make_account(prefix="prov-preview-zero")
    monkeypatch.setattr(external_data, "get_country_context", lambda _: None)
    payload = {**PROJECT, "co2_per_capita": 0}
    headers = bearer(owner.username)
    with database.SessionLocal() as db:
        counts = db.query(Evaluation).count(), db.query(PredictionLog).count()
    preview = client.post("/api/v1/evaluate", json=payload, headers=headers)
    assert preview.status_code == 200
    assert preview.headers["cache-control"] == "private, no-store"
    body = preview.json()
    assert body["saved"] is False and body["evaluation_id"] is None
    snapshot = body["calculation_provenance"]
    assert snapshot["model"]["status"] == "not_applicable"
    assert next(item["value"] for item in snapshot["inputs"] if item["name"] == "co2_per_capita") == 0
    effective = next(item for item in snapshot["calculation_values"] if item["name"] == "co2_per_capita")
    assert effective["value"] == 7.5
    assert effective["source"] == "SORA.Earth methodology default"
    with database.SessionLocal() as db:
        assert (db.query(Evaluation).count(), db.query(PredictionLog).count()) == counts

    saved = client.post("/api/v1/evaluate?save=true", json=payload, headers=headers)
    assert saved.status_code == 201
    assert saved.json()["calculation_provenance"] == snapshot
    assert _detail(client, owner, saved.json()["evaluation_id"])["calculation_provenance"] == snapshot


def test_macro_response_does_not_claim_a_model(client, monkeypatch):
    monkeypatch.setattr(external_data, "get_country_context", lambda _: None)
    response = client.post("/api/v1/evaluate", json={**PROJECT, "renewable_share":55})
    assert response.status_code == 200
    assert response.json()["model_identity"] == "formula:macro"


@pytest.mark.parametrize("source", ["rf", "ensemble"])
@pytest.mark.parametrize("matrix", [
    [[None, 0.75]],
    [[0.9, 0.75]],
    [[0.1, 0.75, 0.15]],
    [[0.25, 0.75], [0.2, 0.8]],
    [[-0.000001, 1.000001]],  # looks like 100% if rounded first
])
def test_bad_model_output_cannot_be_saved_or_exported(client, make_account, monkeypatch, source, matrix):
    from app import main

    owner = make_account(prefix="invalid-prob")
    headers = bearer(owner.username)
    broken = SimpleNamespace(classes_=[0, 1], predict_proba=lambda _: matrix)
    if source == "rf":
        monkeypatch.setattr(main.champion.model, "predict_proba", broken.predict_proba)
    else:
        monkeypatch.setattr(main, "ensemble_model_v2", broken)

    for path in ("evaluate?save=true", "what-if", "report/pdf"):
        response = client.post(f"/api/v1/{path}", json=PROJECT, headers=headers)
        assert response.status_code == 503, path
        assert response.headers["cache-control"] == "private, no-store"
        assert set(response.json()) == {"detail"}
        assert PROJECT["name"] not in response.text

    with database.SessionLocal() as session:
        assert session.query(Evaluation).filter_by(owner_user_id=owner.id).count() == 0
        assert session.query(PredictionLog).filter_by(owner_user_id=owner.id).count() == 0


def test_blocking_between_authentication_and_save_refuses_without_writing(client, make_account, monkeypatch):
    import app.main as main
    owner = make_account(prefix='block-before-save')
    original = main.calculate_esg
    def block_after_calculation(*args, **kwargs):
        result = original(*args, **kwargs)
        with database.SessionLocal.begin() as session:
            session.get(database.User, owner.id).is_blocked = True
        return result
    monkeypatch.setattr(main, 'calculate_esg', block_after_calculation)
    response = client.post('/api/v1/evaluate?save=true', json=PROJECT, headers=bearer(owner.username))
    assert response.status_code == 401
    with database.SessionLocal() as session:
        assert session.query(Evaluation).filter_by(owner_user_id=owner.id).count() == 0
        assert session.query(PredictionLog).filter_by(owner_user_id=owner.id).count() == 0


@pytest.mark.parametrize("density", [0, 237])
@pytest.mark.parametrize("save", [False, True])
def test_density_alone_cannot_select_an_all_default_macro_assessment(client, make_account, monkeypatch, density, save):
    import app.api.evaluate as api
    import app.main as main

    owner = make_account(prefix="density-only")
    headers = bearer(owner.username)

    def unexpected(*args, **kwargs):
        pytest.fail("A density-only request must stop before calculation, enrichment or persistence")

    monkeypatch.setattr(api, "_macro_esg_from_payload", unexpected)
    monkeypatch.setattr(main, "calculate_esg", unexpected)
    monkeypatch.setattr(api.external_data, "get_country_context", unexpected)
    monkeypatch.setattr(api, "save_evaluation", unexpected)
    response = client.post("/api/v1/evaluate", params={"save": save}, headers=headers,
                           json={**PROJECT, "population_density": density})
    assert response.status_code == 422
    assert response.headers["cache-control"] == "private, no-store"
    detail = response.json()["detail"]
    assert detail["reason_code"] == "unsupported_macro_trigger"
    assert "population_density" not in detail["supported_indicators"]
    assert "co2_per_capita" in detail["supported_indicators"]


@pytest.mark.parametrize("save", [False, True])
def test_bad_macro_indicators_stop_before_calculation_and_save(client, make_account, monkeypatch, save):
    import app.api.evaluate as api

    def unexpected(*args, **kwargs):
        pytest.fail("Invalid indicators must stop before calculation, enrichment or persistence")

    owner = make_account(prefix="macro-invalid")
    monkeypatch.setattr(api, "_macro_esg_from_payload", unexpected)
    monkeypatch.setattr(api.external_data, "get_country_context", unexpected)
    monkeypatch.setattr(api, "save_evaluation", unexpected)
    invalid = {
        "rule_of_law": False, "political_stability": [], "forest_area": {},
        "renewable_share": "private-example", "co2_per_capita": "NaN",
        "industrial_share": "-Infinity", "gdp_per_capita": 10**400,
    }
    response = client.post("/api/v1/evaluate", params={"save": save}, headers=bearer(owner.username),
                           json={**PROJECT, **invalid, "energy_intensity": 2.5})
    assert response.status_code == 422
    assert response.headers["cache-control"] == "private, no-store"
    detail = response.json()["detail"]
    assert detail["reason_code"] == "invalid_macro_indicators"
    assert detail["fields"] == sorted(invalid)
    assert "private-example" not in response.text


def test_density_is_ignored_beside_a_used_indicator_and_null_preserves_project_mode(client, monkeypatch):
    monkeypatch.setattr(external_data, "get_country_context", lambda _: None)
    for value in (0, 3.2):
        data = {**PROJECT, "co2_per_capita": value}
        direct = client.post("/api/v1/evaluate", json=data)
        mixed = client.post("/api/v1/evaluate", json={**data, "population_density": 237})
        assert direct.status_code == mixed.status_code == 200
        assert direct.json()["model_identity"] == mixed.json()["model_identity"] == "formula:macro"
        assert direct.json()["calculation_provenance"] == mixed.json()["calculation_provenance"]
        assert direct.json()["total_score"] == mixed.json()["total_score"]
    response = client.post("/api/v1/evaluate", json={**PROJECT, "population_density": None})
    assert response.status_code == 200
    assert response.json()["calculation_provenance"]["methodology"]["id"] == "sora-esg-project-v1"


@pytest.mark.parametrize("save", [False, True])
@pytest.mark.parametrize("payload", [
    {"project": PROJECT}, {"projects": [PROJECT]}, {}, {"project_name": "PRIVATE-VALUE"},
    {k: v for k, v in PROJECT.items() if k != "duration_months"},
    {**PROJECT, "budget_usd": 12345.25}, {**PROJECT, "co2_reduction_tons_per_year": 0},
    {**PROJECT, "social_impact_score": 1}, {**PROJECT, "project_duration_months": 49},
    {**PROJECT, "country": "France"}, {**PROJECT, "project_name": "PRIVATE-VALUE"},
    {**PROJECT, "social_impact": True}, {**PROJECT, "co2_reduction": False},
    {**PROJECT, "duration_months": True}, {**PROJECT, "budget": "PRIVATE-VALUE"},
    {**PROJECT, "region": "PRIVATE-VALUE"}, {**PROJECT, "budget": 10**400},
    {**PROJECT, "country": "France", "renewable_share": 25},
])
def test_bad_project_never_becomes_a_default_assessment(client, make_account, monkeypatch, save, payload):
    owner = make_account(prefix="input-contract")
    monkeypatch.setattr(external_data, "get_country_context", lambda _: None)
    with database.SessionLocal() as session:
        def counts():
            return tuple(session.query(table).count() for table in (Evaluation, PredictionLog))

        before = counts()
        result = client.post("/api/v1/evaluate", params={"save": save}, json=payload,
                             headers=bearer(owner.username))
        assert result.status_code == 422
        assert result.headers["cache-control"] == "private, no-store"
        assert "PRIVATE-VALUE" not in result.text
        assert counts() == before


def test_equal_project_aliases_preserve_requested_zero_and_cents(client, make_account, monkeypatch):
    owner = make_account(prefix="alias-match")
    payload = {**PROJECT, "budget": 12345.25, "budget_usd": "12345.25", "country": PROJECT["region"],
               "co2_reduction": "0", "co2_reduction_tons_per_year": 0, "project_name": PROJECT["name"]}
    saved = _detail(client, owner, _save(client, owner, monkeypatch, payload))
    inputs = {item["name"]: item["value"] for item in saved["calculation_provenance"]["inputs"]}
    assert inputs["co2_reduction"] == 0
    assert inputs["budget"] == 12345.25
    assert saved["name"] == payload["name"]

def test_country_sources_in_preview_and_saved_report(client, make_account, monkeypatch):
    from app.country_benchmarks import SOURCES
    owner = make_account(prefix="prov-sources")
    eid = _save(client, owner, monkeypatch)
    preview = client.post("/api/v1/report/pdf", json=PROJECT)
    monkeypatch.setitem(SOURCES, "renewable_share", {"source": "Later", "year": 2031})
    saved = client.get(f"/api/v1/history/{eid}/report.pdf", headers=bearer(owner.username))
    for report in (preview, saved):
        text = " ".join(_pdf_text(report).split())
        for component in ("46.3 % electricity output", "6.9 tCO2e/person/year", "0.95 index 0-1",
                          "56104 current USD/person", "EG.ELC.RNEW.ZS", "EN.GHG.CO2.PC.CE.AR5",
                          "NY.GDP.PCAP.CD", "2011-2021", "2024", "2022", "2026-09-29",
                          "country year unspecified", "final energy consumption"):
            assert component in text
        assert "Later" not in text and "2031" not in text


def test_fallback_does_not_inherit_country_attribution(client, make_account, monkeypatch):
    from app.country_benchmarks import BENCHMARKS
    owner = make_account(prefix="prov-fallback")
    monkeypatch.delitem(BENCHMARKS, "Germany")
    eid = _save(client, owner, monkeypatch)
    preview = client.post("/api/v1/report/pdf", json=PROJECT)
    snapshot = _detail(client, owner, eid)["calculation_provenance"]
    assert snapshot["location"]["benchmark_country"] == "Global Average"
    fields = snapshot["calculation_values"][:4]
    assert len(fields) == 4
    for field in fields:
        assert field["status"] == "unknown"
        assert all(field[name] is None for name in ("source", "period", "series", "retrieved_at"))
    saved = client.get(f"/api/v1/history/{eid}/report.pdf", headers=bearer(owner.username))
    for report in (preview, saved):
        text = " ".join(_pdf_text(report).split())
        assert "Global Average fallback" in text
        assert "28.3 % electricity output" in text and "EG.ELC.RNEW.ZS" not in text
        assert "2011-2021" not in text

@pytest.mark.parametrize("country,expected", [("Finland", 2021), ("Germany", "2011-2021")])
def test_electricity_has_its_own_period_and_no_guessed_retrieval_date(client, monkeypatch, country, expected):
    monkeypatch.setattr(external_data, "get_country_context", lambda _: None)
    payload = {**PROJECT, "region": country}
    answer = client.post("/api/v1/evaluate", json=payload).json()
    fields = {v["name"]: v for v in answer["calculation_provenance"]["calculation_values"]}
    renewable = fields["renewable_share"]
    assert renewable["period"] == expected
    assert renewable["source"] == ("World Bank" if country == "Finland" else None)
    assert renewable["status"] == ("known" if country == "Finland" else "unknown")
    assert renewable["retrieved_at"] is None
    assert fields["hdi"]["retrieved_at"] == "2026-09-29"
    assert fields["co2_per_capita"]["period"] == 2024
    report = " ".join(_pdf_text(client.post("/api/v1/report/pdf", json=payload)).split())
    assert str(expected) in report
    assert ("country year unspecified" in report) == (country == "Germany")
    assert ("comparison window only" in report) == (country == "Germany")
    assert ("Source unknown" in report) == (country == "Germany")
    if country == "Finland":
        assert "52.9 % electricity output" in report and "2011-2021" not in report
