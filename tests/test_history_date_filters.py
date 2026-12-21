"""Exercise the real history query using synthetic records, never live data."""
import sys
import os
from pathlib import Path
import uuid
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
import sqlalchemy as sa
from fastapi import HTTPException, Request, Response
from sqlalchemy.orm import sessionmaker

from app.auth import UserInfo
from app.database import Base, Evaluation, User
from app.api.evaluate import get_history
from app.services import evaluation_store


def _owned_postgres_url(url):
    parsed = sa.engine.make_url(url)
    socket = Path(str(parsed.query.get('host', '')))
    safe = (
        parsed.get_backend_name() == 'postgresql'
        and parsed.database == 'sora_history_synthetic'
        and parsed.host is None and parsed.port is None
        and set(parsed.query) == {'host', 'port'}
        and socket.is_absolute() and socket == socket.resolve()
        and socket.name == 'socket'
        and socket.parent.parent == Path('/private/tmp')
        and socket.parent.name.startswith('sora-history-date-pg-')
        and (socket.parent / '.history-date-test-owned').is_file()
    )
    if not safe:
        raise ValueError('History tests require an owned local synthetic PostgreSQL socket')
    return url


@pytest.mark.parametrize('url', [
    'sqlite:////private/tmp/sora_history_synthetic',
    'postgresql://test@203.0.113.1/sora_history_synthetic',
    'postgresql://test@/sora_history_synthetic?host=/private/tmp/sora-history-date-pg-fake/socket&port=55493&hostaddr=203.0.113.1',
    'postgresql://test@localhost/sora_history_synthetic',
    'postgresql://test@/sora_history_synthetic?host=/tmp',
    'postgresql://test@/production?host=/private/tmp/sora-history-date-pg-fake/socket',
])
def test_refuses_unowned_or_remote_database_urls(url):
    with pytest.raises(ValueError):
        _owned_postgres_url(url)


@pytest.fixture
def history(tmp_path, monkeypatch):
    url = os.environ.get('HISTORY_DATE_TEST_URL')
    if url:
        _owned_postgres_url(url)
    engine = sa.create_engine(url or ('sqlite:///' + str(tmp_path / 'history.db')),
        connect_args={'options': '-c timezone=Pacific/Honolulu'} if url else {})
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine)
    owner, other = uuid.uuid4(), uuid.uuid4()
    with factory.begin() as db:
        for uid in (owner, other):
            db.add(User(id=uid, username=str(uid), role='specialist',
                        password_hash='$argon2id$synthetic-not-for-login'))
        db.flush()
        # Both owners have the same literal percent sign in a region.
        regions = {1: "North%A", 2: "North_A/East", 3: "NorthXA",
                   4: "South%B", 5: "North%A", 6: r"North\A"}
        for id_, uid, saved in [
            (1, owner, '2026-12-03T00:00:00+00:00'),
            (2, owner, '2026-12-03T23:59:59.999999+00:00'),
            (3, owner, '2026-12-04T00:00:00+00:00'),
            (4, owner, None),
            (5, other, '2026-12-03T12:00:00+00:00'),
            (6, owner, '2026-12-02T23:59:59.999999+00:00'),
        ]:
            db.add(Evaluation(id=id_, owner_user_id=uid, data_scope='pilot', region=regions[id_],
                # Deliberately wrong legacy value: filters must use saved_at_utc.
                created_at=datetime(2000, 1, 1),
                saved_at_utc=datetime.fromisoformat(saved) if saved else None))
    monkeypatch.setitem(sys.modules, 'app.main', SimpleNamespace(get_db_sync=factory, app=SimpleNamespace(dependency_overrides={})))
    actor = UserInfo(user_id=str(owner), username='synthetic', role='specialist')
    def read(**kwargs):
        args = dict(region=None, risk_level=None, date_from=None, date_to=None,
                    min_score=None, max_score=None, limit=50, offset=0)
        args.update(kwargs)
        response = Response()
        result = get_history(Request({'type': 'http', 'method': 'GET', 'path': '/history', 'headers': []}),
                             response, actor=actor, **args)
        assert response.headers['cache-control'] == 'private, no-store'
        return result
    yield read
    Base.metadata.drop_all(engine)
    engine.dispose()


def ids(page):
    return {row.id for row in page.items}


@pytest.mark.parametrize("needle, expected", [
    ("%", {1, 4}), ("_", {2}), ("/", {2}), ("\\", {6}),
    ("TH%a", {1}), ("north_a", {2}), ("NORTH", {1, 2, 3, 6}), ("%%", set()),
])
def test_region_is_a_literal_case_insensitive_substring_of_visible_rows(history, needle, expected):
    page = history(region=needle)
    assert ids(page) == expected
    assert page.total == len(expected)


def test_literal_region_count_and_page_honor_date_and_owner_scope(history):
    assert ids(history(region="%", date_from="2026-12-03")) == {1}
    page = history(region="%", limit=1, offset=1)
    assert page.total == 2 and ids(page) == {1}


def test_calendar_day_includes_last_microsecond_and_excludes_next_day_and_other_owner(history):
    page = history(date_from='2026-12-03', date_to='2026-12-03')
    assert ids(page) == {1, 2} and page.total == 2


def test_unfiltered_history_preserves_unknown_legacy_time_and_owner_scope(history):
    assert ids(history()) == {1, 2, 3, 4, 6}
    assert ids(history(date_to='2026-12-03')) == {1, 2, 6}
    assert ids(history(date_from='2026-12-03')) == {1, 2, 3}


def test_timestamp_instant_offsets_and_naive_utc_are_equivalent(history):
    for instant in ['2026-12-03T00:00:00Z', '2026-12-03T03:00:00+03:00', '2026-12-03T00:00:00']:
        assert ids(history(date_from=instant, date_to=instant)) == {1}
    assert ids(history(date_to='2026-12-03T23:59:59')) == {1, 6}


def test_total_and_page_use_same_date_and_owner_predicate(history):
    page = history(date_from='2026-12-03', date_to='2026-12-03', limit=1, offset=1)
    assert page.total == 2 and len(page.items) == 1 and ids(page) <= {1, 2}


@pytest.mark.parametrize('lower,upper', [
    ('bad', None), ('2026-02-30', None), ('', None), (None, 'bad'),
    ('2026-12-04', '2026-12-03'),
    ('2026-12-03T00:00:00Z', '2026-12-03T00:00:00+03:00'),
    ('9999-12-31T23:00:00-03:00', None),
])
def test_invalid_or_inverted_dates_refuse_before_database_access(monkeypatch, lower, upper):
    def forbidden():
        pytest.fail('invalid dates opened database')
    monkeypatch.setitem(sys.modules, 'app.main', SimpleNamespace(get_db_sync=forbidden, app=SimpleNamespace(dependency_overrides={})))
    with pytest.raises(HTTPException) as error:
        get_history(Request({'type':'http'}), Response(), region=None, risk_level=None,
            date_from=lower, date_to=upper, min_score=None, max_score=None,
            limit=50, offset=0, actor=UserInfo(user_id=str(uuid.uuid4()), username='synthetic', role='specialist'))
    assert error.value.status_code == 422
    assert error.value.headers == {'Cache-Control': 'private, no-store'}


def test_future_legacy_field_is_utc_without_consulting_host_timezone(monkeypatch):
    class Clock(datetime):
        @classmethod
        def now(cls, tz):
            assert tz is timezone.utc
            return cls(2026, 12, 3, 23, 59, 59, 999999, tzinfo=tz)
        def astimezone(self, *args, **kwargs):
            raise AssertionError('must not convert to host timezone')
    monkeypatch.setattr(evaluation_store, 'datetime', Clock)
    project = SimpleNamespace(name='Synthetic', budget=1, co2_reduction=1, social_impact=1, duration_months=1)
    result = dict(total_score=1, environment_score=1, social_score=1, economic_score=1, success_probability=1, risk_level='LOW')
    row = evaluation_store.evaluation_row(project=project, result=result, recommendation='',
        region_name='', lat=0, lon=0, owner_user_id=uuid.uuid4(), data_scope='pilot', calculation_provenance=None)
    assert row.created_at == datetime(2026, 12, 3, 23, 59, 59, 999999)
    assert row.saved_at_utc == row.created_at.replace(tzinfo=timezone.utc)
