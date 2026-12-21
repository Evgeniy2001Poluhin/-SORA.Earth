"""Regression expectations for private Co-Pilot conversation history."""

import json

import pytest
import sqlalchemy as sa
from fastapi.testclient import TestClient

from app import database as db
from tests._auth_tokens import bearer


@pytest.fixture
def client(monkeypatch):
    from app.main import app
    from app.api import copilot_api

    monkeypatch.setattr(
        copilot_api,
        "explain_prediction",
        lambda **kwargs: {
            "executive_summary": "local summary",
            "recommendation": "local recommendation",
        },
    )
    monkeypatch.setattr(copilot_api, "_retrieve_sources", lambda *args, **kwargs: [])
    monkeypatch.setattr(
        copilot_api,
        "answer_qa",
        lambda **kwargs: {
            "answer": "local answer",
            "mode": "template",
            "tokens_used": 1,
        },
    )
    return TestClient(app)


def create_chat(client, headers):
    response = client.post(
        "/api/v1/copilot/explain",
        headers=headers,
        json={"probability": 0.6, "features": {"budget": 123}},
    )
    assert response.status_code == 200
    return response.json()["session_id"]


def test_owner_can_read_chat_but_other_account_cannot(client):
    owner = bearer("viewer")
    other = bearer("analyst")
    session_id = create_chat(client, owner)

    owned = client.get(
        f"/api/v1/copilot/sessions/{session_id}", headers=owner
    )
    assert owned.status_code == 200
    assert owned.json()["id"] == session_id

    listing = client.get("/api/v1/copilot/sessions", headers=other)
    assert listing.status_code == 200
    assert session_id not in [item["id"] for item in listing.json()["sessions"]]

    response = client.get(
        f"/api/v1/copilot/sessions/{session_id}", headers=other
    )
    assert response.status_code == 404


@pytest.mark.parametrize(
    ("method", "path", "body"),
    [
        (
            "post",
            "/api/v1/copilot/explain",
            {"probability": 0.7, "features": {}, "session_id": "SESSION_ID"},
        ),
        (
            "post",
            "/api/v1/copilot/explain/stream",
            {"probability": 0.7, "features": {}, "session_id": "SESSION_ID"},
        ),
        (
            "post",
            "/api/v1/copilot/qa",
            {"session_id": "SESSION_ID", "question": "local question"},
        ),
        ("delete", "/api/v1/copilot/sessions/SESSION_ID", None),
    ],
)
def test_other_account_cannot_continue_query_or_delete_chat(
    client, method, path, body
):
    owner = bearer("viewer")
    other = bearer("analyst")
    session_id = create_chat(client, owner)

    before_response = client.get(
        f"/api/v1/copilot/sessions/{session_id}", headers=owner
    )
    assert before_response.status_code == 200
    before = before_response.json()

    request_path = path.replace("SESSION_ID", session_id)
    if body is None:
        response = getattr(client, method)(request_path, headers=other)
    else:
        request_body = {
            key: session_id if value == "SESSION_ID" else value
            for key, value in body.items()
        }
        response = getattr(client, method)(
            request_path, headers=other, json=request_body
        )

    assert response.status_code == 404
    after = client.get(f"/api/v1/copilot/sessions/{session_id}", headers=owner)
    assert after.status_code == 200
    assert after.json() == before


def test_guest_explain_does_not_create_session(client):
    response = client.post(
        "/api/v1/copilot/explain",
        json={"probability": 0.4, "features": {}},
    )

    assert response.status_code == 200
    assert "session_id" not in response.json()


@pytest.mark.parametrize(
    "path",
    ["/api/v1/copilot/explain", "/api/v1/copilot/explain/stream"],
)
def test_guest_cannot_use_session_id(client, path):
    response = client.post(
        path,
        json={
            "probability": 0.4,
            "features": {},
            "session_id": "private-test-session",
        },
    )

    assert response.status_code == 401


@pytest.mark.parametrize("role", ["viewer", "analyst", "admin"])
def test_account_has_its_own_stream_and_follow_ups(client, role):
    headers = bearer(role)
    body = {"probability": 0.6, "features": {}}
    response = client.post("/api/v1/copilot/explain/stream?speed=fast", headers=headers, json=body)
    assert response.status_code == 200
    assert "no-store" in response.headers["cache-control"]
    sid = json.loads(response.text.splitlines()[0][6:])["session_id"]
    assert sid
    continued = client.post(
        "/api/v1/copilot/explain", headers=headers, json={**body, "session_id": sid},
    )
    assert continued.json()["session_id"] == sid
    follow_up = client.post(
        "/api/v1/copilot/qa", headers=headers, json={"session_id": sid, "question": "follow up"},
    )
    assert follow_up.json()["answer"] == "local answer"
    response = client.get(f"/api/v1/copilot/sessions/{sid}", headers=headers)
    assert "no-store" in response.headers["cache-control"]
    assert "owner_user_id" not in response.json()
    messages = response.json()["messages"]
    assert [m["role"] for m in messages] == ["user", "assistant"] * 3
    assert [m["content"] for m in messages[-2:]] == ["follow up", "local answer"]
    assert len({m["id"] for m in messages}) == 6
    assert client.delete(f"/api/v1/copilot/sessions/{sid}", headers=headers).status_code == 200
    with db.SessionLocal() as session:
        assert session.get(db.CopilotChat, sid) is None
        assert session.scalar(sa.select(db.CopilotTurn).filter_by(chat_id=sid)) is None


def test_guest_stream_is_ephemeral_and_history_requires_auth(client, monkeypatch):
    from app.services import sessions

    monkeypatch.setattr(sessions, "append_turn", lambda *_: pytest.fail("guest write"))
    body = {"probability": 0.6, "features": {}}
    assert client.post("/api/v1/copilot/explain", json=body).status_code == 200
    response = client.post("/api/v1/copilot/explain/stream?speed=fast", json=body)
    assert response.status_code == 200
    assert json.loads(response.text.splitlines()[0][6:]).get("session_id") is None
    assert client.get("/api/v1/copilot/sessions").status_code == 401
    assert client.get("/api/v1/copilot/sessions/missing").status_code == 401
    assert client.delete("/api/v1/copilot/sessions/missing").status_code == 401
    assert client.post(
        "/api/v1/copilot/qa", json={"session_id": "missing", "question": "q"},
    ).status_code == 401
    assert client.post(
        "/api/v1/copilot/explain", headers={"Authorization": "Bearer invalid"}, json=body,
    ).status_code == 401


def test_even_admin_cannot_read_or_reuse_a_foreign_chat(client, monkeypatch):
    from app.api import copilot_api

    owner, other = bearer("viewer"), bearer("admin")
    sid = create_chat(client, owner)
    path = "/api/v1/copilot/sessions/"
    assert client.get(path + sid, headers=other).status_code == 404
    assert client.delete(path + sid, headers=other).status_code == 404
    monkeypatch.setattr(copilot_api, "explain_prediction", lambda **_: pytest.fail("unexpected inference"))
    monkeypatch.setattr(copilot_api, "_retrieve_sources", lambda *_: pytest.fail("unexpected retrieval"))
    for ref in (sid, "unknown", ""):
        for suffix in ("", "/stream"):
            response = client.post(
                "/api/v1/copilot/explain" + suffix, headers=other,
                json={"session_id": ref, "features": {}, "probability": 0.3},
            )
            assert response.status_code == 404
            assert response.json() == {"detail": "session not found"}
        assert client.post(
            "/api/v1/copilot/qa", headers=other, json={"question": "q", "session_id": ref},
        ).status_code == 404
    assert client.get(path + sid, headers=owner).status_code == 200


def test_delete_during_inference_never_resurrects_a_chat(client, monkeypatch):
    from app.api import copilot_api

    headers = bearer("viewer")
    sid = create_chat(client, headers)
    path = f"/api/v1/copilot/sessions/{sid}"

    def compute(**kwargs):
        assert client.delete(path, headers=headers).status_code == 200
        return {"recommendation": "not saved"}

    monkeypatch.setattr(copilot_api, "explain_prediction", compute)
    reply = client.post("/api/v1/copilot/explain/stream", headers=headers, json={
        "session_id": sid, "probability": 0.6, "features": {},
    })
    assert reply.status_code == 404
    assert client.get(path, headers=headers).status_code == 404


def test_failed_turn_rolls_back_both_creation_and_continuation(client):
    headers = bearer("analyst")
    sid = create_chat(client, headers)
    path = "/api/v1/copilot/sessions"
    before = client.get(path, headers=headers).json()
    original = client.get(f"{path}/{sid}", headers=headers).json()

    def fail_insert(*_):
        raise sa.exc.SQLAlchemyError("synthetic private content")

    sa.event.listen(db.CopilotTurn, "before_insert", fail_insert)
    try:
        for method, payload in (
            ("explain", {"features": {}, "probability": 0.3}),
            ("explain/stream", {"features": {}, "probability": 0.3, "session_id": sid}),
            ("qa", {"session_id": sid, "question": "q"}),
        ):
            response = client.post("/api/v1/copilot/" + method, headers=headers, json=payload)
            assert response.status_code == 503
            assert response.json() == {"detail": "Chat history unavailable"}
    finally:
        sa.event.remove(db.CopilotTurn, "before_insert", fail_insert)
    assert client.get(path, headers=headers).json() == before
    assert client.get(f"{path}/{sid}", headers=headers).json() == original
    with db.SessionLocal() as session:
        assert session.get(db.CopilotChat, sid).turn_count == 1


def test_two_analysts_with_distinct_accounts_have_disjoint_history(client, make_account):
    from app.auth import create_access_token

    a, b = [make_account(role="analyst") for _ in range(2)]
    headers_a = {"Authorization": f"Bearer {create_access_token(a)}"}
    headers_b = {"Authorization": f"Bearer {create_access_token(b)}"}
    path = "/api/v1/copilot/sessions"
    a_id = create_chat(client, headers_a)
    b_id = create_chat(client, headers_b)
    for own, foreign, headers in ((a_id, b_id, headers_a), (b_id, a_id, headers_b)):
        listing = client.get(path + "?limit=1", headers=headers)
        assert [chat["id"] for chat in listing.json()["sessions"]] == [own]
        assert client.get(f"{path}/{foreign}", headers=headers).status_code == 404
        assert client.delete(f"{path}/{foreign}", headers=headers).status_code == 404
        assert client.get(f"{path}/{own}", headers=headers).status_code == 200


def test_overlapping_turns_are_saved_as_ordered_pairs(make_account):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    from app.services import sessions

    owner = make_account(role="analyst").id
    sid = sessions.append_turn(owner, None, "initial", "start", [])
    ready = Barrier(2, timeout=5)

    def write(n):
        ready.wait()
        return sessions.append_turn(owner, sid, f"q{n}", f"a{n}", [f"source{n}"])

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert list(pool.map(write, (1, 2))) == [sid, sid]
    messages = sessions.get_session(owner, sid)["messages"]
    assert len(messages) == 6
    assert {m["content"] for m in messages[2::2]} == {"q1", "q2"}
    for question, reply in zip(messages[2::2], messages[3::2]):
        n = question["content"][-1]
        assert reply["content"] == f"a{n}"
        assert reply["citations"] == [f"source{n}"]
