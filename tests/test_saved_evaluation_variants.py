"""A variant is a new private assessment, linked only to its owner's source."""
from io import BytesIO
from pypdf import PdfReader
import pytest
from app import database, external_data
from app.database import Evaluation, PredictionLog
from tests._auth_tokens import bearer

PROJECT = {"name": "Original solar", "budget": 250000, "co2_reduction": 210,
           "social_impact": 8, "duration_months": 24, "category": "Solar Energy", "region": "Germany"}

@pytest.fixture(autouse=True)
def offline_context(monkeypatch):
    monkeypatch.setattr(external_data, "get_country_context", lambda _: None)

def save(client, actor, *, source=None, payload=None):
    url = "/api/v1/evaluate?save=true"
    if source is not None: url += f"&variant_of={source}"
    return client.post(url, json=payload or PROJECT, headers=bearer(actor.username))

def detail(client, actor, eid):
    r = client.get(f"/api/v1/history/{eid}", headers=bearer(actor.username))
    assert r.status_code == 200, r.text
    return r.json()

def test_new_variant_keeps_original_and_appears_in_history(client, make_account):
    owner = make_account(prefix="variant-owner")
    original = save(client, owner); assert original.status_code == 201
    source = original.json()["evaluation_id"]
    before = detail(client, owner, source)
    child = save(client, owner, source=source, payload={**PROJECT, "name": "Changed solar", "budget": 350000})
    assert child.status_code == 201, child.text
    eid = child.json()["evaluation_id"]; assert eid != source
    stored = detail(client, owner, eid)
    assert stored["source_evaluation_id"] == source
    assert stored["variant_of_evaluation_id"] == source
    assert child.json()["calculation_provenance"] == stored["calculation_provenance"]
    assert stored["calculation_provenance"]["variant_of"] == {"evaluation_id": source}
    assert stored["budget"] == 350000
    assert detail(client, owner, source) == before
    listing = client.get("/api/v1/history", headers=bearer(owner.username)).json()["items"]
    assert next(r for r in listing if r["id"] == eid)["variant_of_evaluation_id"] == source

@pytest.mark.parametrize("role", ["specialist", "admin"])
def test_source_must_belong_to_the_saving_account_even_for_admin(client, make_account, role):
    a = make_account(prefix="source-owner")
    b = make_account(prefix="variant-other", role=role)
    source = save(client, a).json()["evaluation_id"]
    foreign = save(client, b, source=source)
    missing = save(client, b, source=2000000000)
    assert foreign.status_code == missing.status_code == 404
    assert foreign.json() == missing.json()
    with database.SessionLocal() as db:
        assert db.query(Evaluation).filter(Evaluation.owner_user_id == b.id).count() == 0
        assert db.query(PredictionLog).filter(PredictionLog.owner_user_id == b.id).count() == 0

def test_variant_parameter_requires_an_explicit_save(client, make_account):
    owner = make_account(prefix="variant-nosave")
    source = save(client, owner).json()["evaluation_id"]
    r = client.post(f"/api/v1/evaluate?variant_of={source}", json=PROJECT, headers=bearer(owner.username))
    assert r.status_code == 422

@pytest.mark.parametrize("key", ["variant_of", "source_evaluation_id", "variant_of_evaluation_id"])
def test_variant_link_cannot_be_forged_in_the_body(client, make_account, key):
    owner = make_account(prefix="variant-forged")
    r = save(client, owner, payload={**PROJECT, key: 1})
    assert r.status_code == 422
    assert key in r.json()["detail"]["fields"]

@pytest.mark.parametrize("source", [0, -1, "not-an-id"])
def test_variant_source_must_be_a_positive_id(client, make_account, source):
    owner = make_account(prefix="variant-invalid")
    r = save(client, owner, source=source)
    assert r.status_code == 422


@pytest.mark.parametrize("role", ["analyst", "viewer"])
def test_read_only_roles_cannot_create_a_variant(client, make_account, role):
    owner = make_account(prefix="variant-read-source")
    source = save(client, owner).json()["evaluation_id"]
    actor = make_account(prefix="variant-reader", role=role)
    assert save(client, actor, source=source).status_code == 403
    r = client.post(f"/api/v1/evaluate?save=true&variant_of={source}", json=PROJECT)
    assert r.status_code == 401


def test_legacy_private_evaluation_can_be_a_source_without_inventing_its_provenance(client, make_account):
    owner = make_account(prefix="variant-legacy")
    with database.SessionLocal() as db:
        row = Evaluation(name="Legacy private", budget=1000, owner_user_id=owner.id,
                         data_scope="pilot", calculation_provenance=None)
        db.add(row);db.commit();source = row.id
    child = save(client, owner, source=source)
    assert child.status_code == 201
    assert detail(client, owner, source)["calculation_provenance"] is None
    assert detail(client, owner, child.json()["evaluation_id"])["variant_of_evaluation_id"] == source


def test_failed_flush_rolls_back_the_variant_and_log_together(client, make_account):
    import sqlalchemy as sa
    owner = make_account(prefix="variant-atomic")
    source = save(client, owner).json()["evaluation_id"]
    seen = []
    def fail_after_both_writes(session, context):
        seen.append((session.query(Evaluation).filter(Evaluation.owner_user_id == owner.id).count(),
                     session.query(PredictionLog).filter(PredictionLog.owner_user_id == owner.id).count()))
        raise sa.exc.SQLAlchemyError("synthetic post-flush refusal")
    cls = database.SessionLocal.class_
    sa.event.listen(cls, "after_flush_postexec", fail_after_both_writes)
    try:
        r = save(client, owner, source=source)
    finally:
        sa.event.remove(cls, "after_flush_postexec", fail_after_both_writes)
    assert r.status_code == 503
    assert seen == [(2, 2)]
    with database.SessionLocal() as db:
        assert db.query(Evaluation).filter(Evaluation.owner_user_id == owner.id).count() == 1
        assert db.query(PredictionLog).filter(PredictionLog.owner_user_id == owner.id).count() == 1


def test_variant_pdf_names_the_original_without_recalculating_it(client, make_account):
    owner = make_account(prefix="variant-pdf")
    source = save(client, owner).json()["evaluation_id"]
    child = save(client, owner, source=source).json()["evaluation_id"]
    r = client.get(f"/api/v1/history/{child}/report.pdf", headers=bearer(owner.username))
    assert r.status_code == 200
    text = "\n".join(p.extract_text() for p in PdfReader(BytesIO(r.content)).pages)
    assert f"Variant of evaluation: {source}" in text


from tests.postgres_scratch import _migrate, empty_scratch_database, requires_postgres, scratch_db


@requires_postgres
def test_variant_migration_keeps_legacy_values_and_adds_nullable_foreign_key():
    import sqlalchemy as sa
    with empty_scratch_database() as url:
        _migrate(url, "c6e4a91d2b70")
        engine = sa.create_engine(url)
        with engine.begin() as conn:
            conn.execute(sa.text("INSERT INTO evaluations (id,name,budget,data_scope) VALUES (801,'legacy variant base',12345,'public')"))
        engine.dispose()
        _migrate(url)
        engine = sa.create_engine(url)
        try:
            with engine.connect() as conn:
                assert tuple(conn.execute(sa.text("SELECT name,budget,source_evaluation_id,calculation_provenance FROM evaluations WHERE id=801")).one()) == ("legacy variant base",12345,None,None)
            fk = next(f for f in sa.inspect(engine).get_foreign_keys("evaluations") if f["name"] == "fk_evaluations_variant_source")
            assert fk["options"]["ondelete"] == "SET NULL"
        finally:
            engine.dispose()


@requires_postgres
def test_postgres_source_delete_keeps_the_variant_and_historical_marker(scratch_db):
    import sqlalchemy as sa
    from sqlalchemy.orm import sessionmaker
    from app.services import evaluation_store
    from tests.test_project_ownership_postgres import _user, _project, RESULT
    engine, url = scratch_db
    Session = sessionmaker(bind=engine)
    owner = _user(Session,"variant-delete-source")
    def put(source=None):
        return evaluation_store.save_evaluation(owner_user_id=owner.id,project=_project(),result=RESULT,
            recommendation="r",region_name="Europe",lat=50,lon=10,latency_ms=1,
            model_version="unknown",threshold=.5,calculation_provenance={"schema_version":1},
            source_evaluation_id=source,session_factory=Session)
    source = put();child = put(source)
    with engine.begin() as conn:
        conn.execute(sa.text("DELETE FROM evaluations WHERE id=:i"),{"i":source})
    with Session() as db:
        row = db.get(Evaluation,child)
        assert row.source_evaluation_id is None
        assert row.variant_of_evaluation_id == source
        assert row.total_score == RESULT["total_score"]
        assert row.owner_user_id == owner.id


@requires_postgres
def test_postgres_source_delete_cannot_race_a_variant_commit(scratch_db):
    """The save holds its source lock until its real commit, not only lookup."""
    import sqlalchemy as sa
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event
    from sqlalchemy.orm import sessionmaker
    from app.services import evaluation_store
    from tests.test_project_ownership_postgres import _user, _project, RESULT
    engine, _ = scratch_db
    Session = sessionmaker(bind=engine)
    owner = _user(Session, "variant-concurrent-delete")
    def put(source=None, factory=Session):
        return evaluation_store.save_evaluation(owner_user_id=owner.id, project=_project(), result=RESULT,
            recommendation="r", region_name="Europe", lat=50, lon=10, latency_ms=1,
            model_version="unknown", threshold=.5, calculation_provenance={"schema_version":1},
            source_evaluation_id=source, session_factory=factory)
    source = put()
    at_commit, release_commit = Event(), Event()
    def waiting_factory():
        session = Session()
        def pause_before_commit(_):
            at_commit.set()
            if not release_commit.wait(10):
                raise AssertionError("the delete probe did not release the commit")
        sa.event.listen(session, "before_commit", pause_before_commit, once=True)
        return session
    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(put, source, waiting_factory)
        try:
            assert at_commit.wait(10), "variant never reached commit"
            with pytest.raises(sa.exc.DBAPIError) as refused:
                with engine.begin() as conn:
                    conn.execute(sa.text("SET LOCAL lock_timeout='200ms'"))
                    conn.execute(sa.text("DELETE FROM evaluations WHERE id=:i"), {"i":source})
            assert refused.value.orig.pgcode == "55P03"  # lock_not_available
        finally:
            release_commit.set()
        child = future.result(timeout=10)
    with Session() as db:
        assert db.get(Evaluation, source) is not None
        assert db.get(Evaluation, child).source_evaluation_id == source
        assert db.query(PredictionLog).filter(PredictionLog.owner_user_id == owner.id).count() == 2


def test_variant_history_pagination_keeps_every_owned_row_and_excludes_other_accounts(client, make_account):
    import sqlalchemy as sa
    from datetime import datetime
    owner = make_account(prefix="variant-pages-owner")
    other = make_account(prefix="variant-pages-other")
    source = save(client, owner).json()["evaluation_id"]
    owned = [source]
    for number in range(23):
        response = save(client, owner, source=source,
                        payload={**PROJECT, "name": f"Owned variant {number}", "budget": 260000 + number})
        assert response.status_code == 201, response.text
        owned.append(response.json()["evaluation_id"])
    hidden = save(client, other, payload={**PROJECT, "name": "Other account private project"})
    assert hidden.status_code == 201
    # Equal timestamps must still give a stable order across a page boundary.
    with database.SessionLocal() as db:
        db.execute(sa.update(Evaluation).where(Evaluation.owner_user_id == owner.id)
                   .values(created_at=datetime(2026, 11, 30, 12)))
        db.commit()
    original_before = detail(client, owner, source)
    pages = []
    for offset in (0, 20, 40):
        response = client.get(f"/api/v1/history?limit=20&offset={offset}", headers=bearer(owner.username))
        assert response.status_code == 200
        page = response.json()
        assert page["total"] == 24
        assert page["limit"] == 20 and page["offset"] == offset
        pages.append(page["items"])
    assert [len(page) for page in pages] == [20, 4, 0]
    rows = [row for page in pages for row in page]
    assert [row["id"] for row in rows] == sorted(owned, reverse=True)
    assert len({row["id"] for row in rows}) == 24
    for row in rows:
        assert row["variant_of_evaluation_id"] == (None if row["id"] == source else source)
        assert "calculation_provenance" not in row  # list does not export the full snapshot
        assert row["id"] != hidden.json()["evaluation_id"]
        assert row["name"] != "Other account private project"
    assert detail(client, owner, source) == original_before


@requires_postgres
def test_variant_downgrade_round_trip_preserves_populated_rows_and_historical_links(scratch_db):
    import os
    import subprocess
    import sys
    import sqlalchemy as sa
    from sqlalchemy.orm import sessionmaker
    from app.services import evaluation_store
    from tests.test_project_ownership_postgres import _user, _project, RESULT
    engine, url = scratch_db
    Session = sessionmaker(bind=engine)
    owner = _user(Session, "variant-roundtrip-owner")
    def put(source=None):
        return evaluation_store.save_evaluation(owner_user_id=owner.id, project=_project(), result=RESULT,
            recommendation="r", region_name="Europe", lat=50, lon=10, latency_ms=1,
            model_version="unknown", threshold=.5, calculation_provenance={"schema_version":1},
            source_evaluation_id=source, session_factory=Session)
    source = put()
    child = put(source)
    def preserved_data():
        with engine.connect() as conn:
            evaluations = conn.execute(sa.text(
                "SELECT id,name,budget,total_score,owner_user_id,data_scope,calculation_provenance "
                "FROM evaluations ORDER BY id")).all()
            logs = conn.execute(sa.text(
                "SELECT id,owner_user_id,data_scope,probability,esg_total_score "
                "FROM predictions_log ORDER BY id")).all()
        return [tuple(row) for row in evaluations], [tuple(row) for row in logs]
    before = preserved_data()
    engine.dispose()
    result = subprocess.run([sys.executable, "-m", "alembic", "downgrade", "c6e4a91d2b70"],
        env={**os.environ, "DATABASE_URL":url.render_as_string(hide_password=False)},
        capture_output=True, text=True, timeout=90)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "source_evaluation_id" not in {column["name"] for column in sa.inspect(engine).get_columns("evaluations")}
    assert preserved_data() == before
    engine.dispose()
    _migrate(url)
    assert preserved_data() == before
    with Session() as db:
        assert db.get(Evaluation, source) is not None
        row = db.get(Evaluation, child)
        assert row.owner_user_id == owner.id and row.data_scope == "pilot"
        assert row.source_evaluation_id is None  # upgrade does not invent a lost navigation pointer
        assert row.variant_of_evaluation_id == source


def test_variant_pdf_does_not_infer_deleted_source_from_a_missing_navigation_pointer(client, make_account):
    owner = make_account(prefix="variant-pdf-missing-pointer")
    source = save(client, owner).json()["evaluation_id"]
    child = save(client, owner, source=source).json()["evaluation_id"]
    # This is the data state produced by the separately exercised downgrade:
    # the original still exists and the historical marker survives, but FK=NULL.
    with database.SessionLocal() as db:
        db.get(Evaluation, child).source_evaluation_id = None
        db.commit()
    assert detail(client, owner, source)["id"] == source
    response = client.get(f"/api/v1/history/{child}/report.pdf", headers=bearer(owner.username))
    assert response.status_code == 200
    text = "\n".join(page.extract_text() for page in PdfReader(BytesIO(response.content)).pages)
    assert f"Variant of evaluation: {source}" in text
    assert "Original link: Unavailable" in text
    assert "No longer available" not in text


@pytest.mark.parametrize("original_name, variant_name", [
    ("Оригинал — solar", "Вариант — higher budget"),
    ("Солнечная электростанция промышленной площадки, очередь А-117",
     "Солнечная электростанция промышленной площадки, очередь Б-218"),
    ("Модернизация объектов теплоснабжения северного района промышленной зоны — этап А-117 с заменой насосных станций",
     "Модернизация объектов теплоснабжения северного района промышленной зоны — этап Б-218 с заменой насосных станций"),
], ids=["short", "shared-prefix", "two-lines"])
def test_comparison_pdf_uses_saved_records_and_requires_access_to_both(
    client, make_account, monkeypatch, original_name, variant_name
):
    import app.main as main

    owner = make_account(prefix="brief-owner")
    other = make_account(prefix="brief-other")
    headers = bearer(owner.username)
    source = save(client, owner, payload={**PROJECT, "name": original_name}).json()["evaluation_id"]
    child = save(client, owner, source=source, payload={
        **PROJECT, "name": variant_name, "budget": 350000
    }).json()["evaluation_id"]
    before, after = detail(client, owner, source), detail(client, owner, child)
    path = f"/api/v1/history/{child}/comparison.pdf"

    def no_calculation(*args, **kwargs):
        pytest.fail("A saved comparison must use recorded values")
    monkeypatch.setattr(main, "calculate_esg", no_calculation)
    monkeypatch.setattr(external_data, "get_country_context", no_calculation)

    response = client.get(path, headers=headers)
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/pdf"
    assert response.headers["cache-control"] == "private, no-store"
    assert response.headers["content-disposition"] == f'attachment; filename="SORA_Comparison_{child}.pdf"'
    pages = PdfReader(BytesIO(response.content)).pages
    assert len(pages) == 1
    text = " ".join(pages[0].extract_text().split())
    for expected in (f"Original #{source}", f"Variant #{child}", before["name"], after["name"],
                     "250,000 USD", "350,000 USD", "Probability estimates are unvalidated",
                     "sora-esg-project-v1"):
        assert expected in text
    a, b = before["total_score"], after["total_score"]
    change = "0.00" if abs(b - a) < 0.005 else f"{b - a:+.2f}"
    assert f"Total ESG index {a:.2f} {b:.2f} {change}" in text
    assert detail(client, owner, source) == before
    assert detail(client, owner, child) == after
    assert client.get(path).status_code == 401
    missing = client.get(f"/api/v1/history/{source}/comparison.pdf", headers=headers)
    assert missing.status_code == 404
    other_response = client.get(path, headers=bearer(other.username))
    assert other_response.status_code == 404 and other_response.json() == missing.json()

    # With a stale relation to another owner's current record the original
    # lookup must apply its own access check and disclose no project data.
    with database.SessionLocal.begin() as db:
        row = db.get(Evaluation, source)
        row.owner_user_id = other.id
    denied = client.get(path, headers=headers)
    assert denied.status_code == 404 and denied.json() == missing.json()


def test_comparison_pdf_explains_differing_methods_and_defaulted_input(client, make_account):
    owner = make_account(prefix="brief-methods")
    source = save(client, owner).json()["evaluation_id"]
    child = save(client, owner, source=source, payload={**PROJECT, "co2_per_capita": 0}).json()["evaluation_id"]
    response = client.get(f"/api/v1/history/{child}/comparison.pdf", headers=bearer(owner.username))
    assert response.status_code == 200
    pages = PdfReader(BytesIO(response.content)).pages
    assert len(pages) == 1
    text = " ".join(pages[0].extract_text().split())
    assert "Score changes are withheld because the recorded methods or weights are missing or differ." in text
    assert "The recorded calculation types differ." in text
    assert "CO₂ per capita 7.5" in text
    assert "Formula-based estimate" in text
    assert "See the saved comparison for all checks." in text
    pair = client.get(f"/api/v1/history/{child}/comparison", headers=bearer(owner.username))
    assert pair.status_code == 200
    points = pair.json()["evidence"]["review_points"]
    assert any("Original: check missing values or sources for Renewable share" in point for point in points)


DIFFERENT_MODELS = "The probabilities came from different recorded models."
UNKNOWN_MODEL = "A shared model identity could not be verified."
DIFFERENT_SOURCES = "The probability sources differ between the records."
MODEL_A = {"status": "confirmed", "identity": "model-a"}
FORMULA = {"status": "not_applicable", "identity": "formula:macro"}


@pytest.mark.parametrize("original_model,variant_model,expected", [
    (MODEL_A, {"status": "confirmed", "identity": "model-b"}, DIFFERENT_MODELS),
    (MODEL_A, {"status": "confirmed", "identity": "unknown"}, UNKNOWN_MODEL),
    ({"identity": "model-a"}, MODEL_A, UNKNOWN_MODEL),
    (MODEL_A, FORMULA, DIFFERENT_SOURCES),
    (MODEL_A, MODEL_A, None),
    (FORMULA, FORMULA, None),
], ids=["different-models", "unknown-model", "missing-status", "model-and-formula", "same-model", "two-formulas"])
def test_comparison_pdf_warns_when_probability_sources_differ(
    client, make_account, original_model, variant_model, expected
):
    owner = make_account(prefix="brief-probability-source")
    source = save(client, owner).json()["evaluation_id"]
    child = save(client, owner, source=source).json()["evaluation_id"]
    with database.SessionLocal.begin() as db:
        for key, model in ((source, original_model), (child, variant_model)):
            record = db.get(Evaluation, key)
            record.calculation_provenance = {**record.calculation_provenance, "model": model}

    response = client.get(f"/api/v1/history/{child}/comparison.pdf", headers=bearer(owner.username))
    assert response.status_code == 200
    pages = PdfReader(BytesIO(response.content)).pages
    assert len(pages) == 1
    text = " ".join(pages[0].extract_text().split())
    for warning in (DIFFERENT_MODELS, UNKNOWN_MODEL, DIFFERENT_SOURCES):
        assert (warning in text) == (expected == warning)
    assert "Probability estimates are unvalidated" in text


def test_comparison_pdf_refuses_a_stale_conclusion_before_rendering(client, make_account, monkeypatch):
    from hashlib import sha256
    from app.services import evaluation_report

    owner = make_account(prefix="two-tabs")
    stranger = make_account(prefix="unrelated")
    headers = bearer(owner.username)
    source = save(client, owner).json()["evaluation_id"]
    variant = save(client, owner, source=source).json()["evaluation_id"]
    path = f"/api/v1/history/{variant}/comparison"
    field = "X-Sora-Comparison-Revision"

    def revision(note):
        return sha256(f"{source}:{variant}:{note or ''}".encode()).hexdigest()

    def update(before, after):
        response = client.put(path + "-note", headers=headers, json={"note": after, "previous_note": before})
        assert response.status_code == 200

    first, second = "Проверить бюджет", "Обновлённое заключение"
    update(None, first)
    displayed = client.get(path, headers=headers).json()["note"]
    assert displayed == first
    update(first, second)
    pdf = path + ".pdf"
    with monkeypatch.context() as blocked:
        blocked.setattr(evaluation_report, "render_saved_comparison",
                        lambda *args: pytest.fail("A stale request must not produce a PDF"))
        for old in [revision(displayed), revision(None), "invalid", ""]:
            refused = client.get(pdf, headers={**headers, field: old})
            assert refused.status_code == 409
            assert refused.headers["cache-control"] == "private, no-store"
            assert field not in refused.headers and second not in refused.text
        assert client.get(pdf, headers={field: revision(first)}).status_code == 401
        assert client.get(pdf, headers={**bearer(stranger.username), field: revision(first)}).status_code == 404

    fresh = client.get(pdf, headers={**headers, field: revision(second)})
    assert fresh.status_code == 200 and fresh.headers[field] == revision(second)
    page = PdfReader(BytesIO(fresh.content)).pages[0]
    assert second in page.extract_text() and first not in page.extract_text()
    update(second, None)
    assert client.get(pdf, headers={**headers, field: revision(second)}).status_code == 409
    assert client.get(pdf, headers={**headers, field: revision(None)}).status_code == 200


def test_pdf_refuses_to_drop_symbols_from_a_saved_conclusion(client, make_account):
    from hashlib import sha256

    owner = make_account(prefix="glyph-owner")
    other = make_account(prefix="glyph-other")
    admin = make_account(prefix="glyph-admin", role="admin")
    headers = bearer(owner.username)
    source = save(client, owner).json()["evaluation_id"]
    variant = save(client, owner, source=source).json()["evaluation_id"]
    base = f"/api/v1/history/{variant}/comparison"
    field = "X-Sora-Comparison-Revision"
    note = "❌ Согласовать проект, участок 100 ㎡"
    assert client.put(base + "-note", headers=headers, json={"note": note, "previous_note": None}).status_code == 200
    revision = sha256(f"{source}:{variant}:{note}".encode()).hexdigest()
    pdf = base + ".pdf"
    assert client.get(pdf, headers={field: revision}).status_code == 401
    assert client.get(pdf, headers={**bearer(other.username), field: revision}).status_code == 404
    assert client.get(pdf, headers={**headers, field: "stale"}).status_code == 409
    for request_headers, can_edit in (
        (headers, True), ({**headers, field: revision}, True), (bearer(admin.username), False),
    ):
        rejected = client.get(pdf, headers=request_headers)
        assert rejected.status_code == 422
        failure = rejected.json()["detail"]
        assert failure["reason_code"] == "unsupported_pdf_characters"
        assert failure["section"] == "conclusion"
        assert failure["can_edit_section"] is can_edit
        assert rejected.headers["cache-control"] == "private, no-store"
        assert "content-disposition" not in rejected.headers and field not in rejected.headers
        assert "Согласовать" not in rejected.text and "❌" not in rejected.text
    assert client.get(base, headers=headers).json()["note"] == note
    replacement = "Не согласовывать. Проверить CO₂ ≥ 5 т/год, участок 100 м²."
    assert client.put(base + "-note", headers=headers, json={"note": replacement, "previous_note": note}).status_code == 200
    assert client.get(pdf, headers={**headers, field: revision}).status_code == 409
    exported = client.get(pdf, headers=headers)
    assert exported.status_code == 200
    assert replacement in PdfReader(BytesIO(exported.content)).pages[0].extract_text()


def test_pdf_refuses_to_drop_units_from_a_saved_project_name(client, make_account):
    owner = make_account(prefix="units-owner")
    headers = bearer(owner.username)
    payload = {**PROJECT, "name": "Участок 100 ㎡"}
    source = save(client, owner, payload=payload).json()["evaluation_id"]
    variant = save(client, owner, source=source).json()["evaluation_id"]
    for path in (f"{source}/report.pdf", f"{variant}/comparison.pdf"):
        rejected = client.get("/api/v1/history/" + path, headers=headers)
        assert rejected.status_code == 422
        assert rejected.json()["detail"]["reason_code"] == "unsupported_pdf_characters"
        assert rejected.json()["detail"]["section"] == "assessment"
        assert rejected.json()["detail"]["can_edit_section"] is False
        assert rejected.headers["cache-control"] == "private, no-store"
        assert "content-disposition" not in rejected.headers and "Участок" not in rejected.text
    base = f"/api/v1/history/{variant}/comparison"
    bad_note = "❌ Не подтверждено"
    assert client.put(base + "-note", headers=headers, json={"note": bad_note, "previous_note": None}).status_code == 200
    both = client.get(base + ".pdf", headers=headers)
    assert both.status_code == 422 and both.json()["detail"]["section"] == "assessment"
    assert both.json()["detail"]["can_edit_section"] is False
    assert detail(client, owner, source)["name"] == payload["name"]


def test_comparison_summary_and_conclusion_are_private_and_reopen_unchanged(client, make_account):
    owner = make_account(prefix="conclusion-owner")
    specialist = make_account(prefix="conclusion-other")
    viewer = make_account(prefix="conclusion-viewer", role="viewer")
    admin = make_account(prefix="conclusion-admin", role="admin")
    header = bearer(owner.username)
    source = save(client, owner, payload={**PROJECT, "co2_per_capita": 4}).json()["evaluation_id"]
    child = save(client, owner, source=source, payload={
        **PROJECT, "budget": 350000, "co2_per_capita": 0
    }).json()["evaluation_id"]
    base_path = f"/api/v1/history/{child}"
    pair_path = base_path + "/comparison"
    note_path = base_path + "/comparison-note"
    before = detail(client, owner, child)
    opened = client.get(pair_path, headers=header)
    assert opened.status_code == 200 and opened.headers["cache-control"] == "private, no-store"
    pair = opened.json()
    assert pair["original"]["id"] == source and pair["variant"]["id"] == child
    assert pair["note"] is None and pair["can_edit_note"] is True
    assert pair["evidence"]["method_status"] == "matching"
    assert pair["evidence"]["scores"][0]["change"] is not None
    assert {"label": "Budget", "original": "250,000 USD", "variant": "350,000 USD"} in pair["evidence"]["changes"]
    assert any("Variant: verify defaults for CO₂ per capita 7.5" in point for point in pair["evidence"]["review_points"])

    note = "Сверить CO2 с паспортом проекта."
    payload = {"note": "  " + note + "\n", "previous_note": None}
    for actor, expected in ((None, 401), (specialist, 404), (viewer, 403), (admin, 404)):
        response = client.put(note_path, headers=bearer(actor.username) if actor else {}, json=payload)
        assert response.status_code == expected
    assert client.get(pair_path, headers=bearer(specialist.username)).status_code == 404
    assert client.get(base_path + "/comparison.pdf", headers=bearer(specialist.username)).status_code == 404
    assert client.put(note_path, headers=header, json={**payload, "note": "x" * 241}).status_code == 422

    saved = client.put(note_path, headers=header, json=payload)
    assert saved.status_code == 200 and saved.json() == {"note": note}
    assert saved.headers["cache-control"] == "private, no-store"
    assert client.put(note_path, headers=header, json=payload).status_code == 200
    conflict = client.put(note_path, headers=header, json={"note": "Earlier draft", "previous_note": None})
    assert conflict.status_code == 409
    assert client.get(pair_path, headers=header).json() == {**pair, "note": note}
    audit_read = client.get(pair_path, headers=bearer(admin.username))
    assert audit_read.status_code == 200 and audit_read.json()["note"] == note
    assert audit_read.json()["can_edit_note"] is False
    with database.SessionLocal() as db:
        events = db.query(database.ProjectAccessEvent).filter_by(
            actor_user_id=admin.id, action="detail", route_template="/api/v1/history/{eval_id}/comparison"
        ).all()
        assert len(events) == 2
        targets = db.query(database.ProjectAccessTarget).filter(
            database.ProjectAccessTarget.event_id.in_([event.id for event in events])
        ).all()
        assert {(target.resource_id, target.effect) for target in targets} == {
            (source, "returned"), (child, "returned"),
        }
    assert detail(client, owner, child) == before
    assert all("comparison_note" not in row for row in client.get("/api/v1/history", headers=header).json()["items"])

    pdf = client.get(base_path + "/comparison.pdf", headers=header)
    assert pdf.status_code == 200
    pages = PdfReader(BytesIO(pdf.content)).pages
    assert len(pages) == 1
    text = " ".join(pages[0].extract_text().split())
    assert "Decision summary" in text and "Checks before deciding" in text
    assert "Specialist conclusion " + note in text
    assert client.put(note_path, headers=header, json={"note": None, "previous_note": note}).status_code == 200
    assert client.get(pair_path, headers=header).json()["note"] is None


def test_conclusion_cannot_be_written_when_live_original_link_is_missing(client, make_account):
    owner = make_account(prefix="conclusion-orphan")
    source = save(client, owner).json()["evaluation_id"]
    child = save(client, owner, source=source).json()["evaluation_id"]
    headers = bearer(owner.username)
    with database.SessionLocal.begin() as db:
        db.get(Evaluation, child).source_evaluation_id = None
    assert client.get(f"/api/v1/history/{child}/comparison", headers=headers).status_code == 404
    assert client.put(f"/api/v1/history/{child}/comparison-note", headers=headers,
                      json={"note": "Paragraph", "previous_note": None}).status_code == 404


@requires_postgres
def test_comparison_note_migration_preserves_existing_variant_and_snapshot():
    import sqlalchemy as sa
    from sqlalchemy.orm import sessionmaker
    from tests.test_project_ownership_postgres import _user

    with empty_scratch_database() as url:
        _migrate(url, "d7f2c8a9e431")
        engine = sa.create_engine(url)
        try:
            owner = _user(sessionmaker(bind=engine), "comparison-note-migration")
            with engine.begin() as conn:
                conn.execute(sa.text(
                    "INSERT INTO evaluations (id, name, data_scope, owner_user_id) "
                    "VALUES (801, 'Original', 'pilot', :owner)"
                ), {"owner": owner.id})
                conn.execute(sa.text(
                    "INSERT INTO evaluations (id, name, data_scope, owner_user_id, total_score, "
                    "source_evaluation_id, calculation_provenance) "
                    "VALUES (802, 'Variant', 'pilot', :owner, 55.25, 801, CAST(:snapshot AS JSONB))"
                ), {"owner": owner.id, "snapshot": '{"schema_version":1,"variant_of":{"evaluation_id":801}}'})
            _migrate(url)
            with engine.connect() as conn:
                row = conn.execute(sa.text(
                    "SELECT name, total_score, source_evaluation_id, calculation_provenance, comparison_note "
                    "FROM evaluations WHERE id=802"
                )).one()
                assert tuple(row) == ("Variant", 55.25, 801,
                                      {"schema_version": 1, "variant_of": {"evaluation_id": 801}}, None)
        finally:
            engine.dispose()

@pytest.mark.parametrize("a_budget,b_budget,a_co2,b_co2,expected,notice", [
    (50_000, 150_000, 150, 150, ("42.08", "63.26", "+21.18"),
     "Budget changed. Both projects report 150 tCO2e/year of CO2 reduction."),
    (150_000, 150_000, 500, 1000, ("80.20", "80.20", "0.00"),
     "The formula caps CO2 reduction at 500 tCO2e/year. Both inputs count as 500."),
    (150_000, 150_000, 450, 1000, ("77.78", "80.20", "+2.42"),
     "The formula caps CO2 reduction at 500 tCO2e/year. Original counts as 450, variant as 500."),
    (150_000, 150_000, 1000, 450, ("80.20", "77.78", "-2.42"),
     "The formula caps CO2 reduction at 500 tCO2e/year. Original counts as 500, variant as 450."),
])
def test_saved_project_limits_agree_in_history_and_pdf(
    client, make_account, a_budget, b_budget, a_co2, b_co2, expected, notice,
):
    owner = make_account(prefix="formula-pair")
    base = {**PROJECT, "social_impact": 7}
    original = save(client, owner, payload={**base, "budget": a_budget, "co2_reduction": a_co2})
    variant = save(client, owner, source=original.json()["evaluation_id"],
                   payload={**base, "budget": b_budget, "co2_reduction": b_co2})
    assert original.status_code == variant.status_code == 201
    url = f"/api/v1/history/{variant.json()['evaluation_id']}/comparison"
    headers = bearer(owner.username)
    evidence = client.get(url, headers=headers).json()["evidence"]
    score = evidence["scores"][0]
    assert (score["original"], score["variant"], score["change"]) == expected
    assert notice in evidence["review_points"]
    brief = client.get(url + ".pdf", headers=headers)
    assert brief.status_code == 200
    pages = PdfReader(BytesIO(brief.content)).pages
    assert len(pages) == 1
    text = " ".join(pages[0].extract_text().split())
    assert notice in text and "Approx. pts" in text
    assert f"Change: {expected[2]} points" in text
    assert "Probability estimates are unvalidated" in text
