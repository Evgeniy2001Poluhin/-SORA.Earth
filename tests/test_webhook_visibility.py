"""Visibility and cache policy for webhook inventory endpoints."""
from datetime import datetime

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import app.api.webhooks as webhooks
from tests._auth_tokens import access_token_for


SECRET = "synthetic-secret-never-return"
URL = "https://hooks.example.invalid/private/path?tenant=synthetic#fragment"
CREATED = datetime(2026, 12, 17, 12, 30, 45)


@pytest.fixture
def actor(make_account):
    return make_account(role="specialist")


@pytest.fixture
def client(actor):
    app = FastAPI()
    app.include_router(webhooks.router)
    # Use the test database for real column projection. These inserts stay
    # inside one uncommitted transaction which is rolled back on fixture exit.
    with webhooks.SessionLocal() as db:
        sub = webhooks.WebhookSubscription(
            url=URL, event_type="drift", secret=SECRET, active=True, created_at=CREATED,
        )
        db.add(sub)
        db.flush()
        db.add(webhooks.WebhookDelivery(
            subscription_id=sub.id, event_type="drift", status_code=204, ok=True, created_at=CREATED,
        ))
        db.flush()
        app.dependency_overrides[webhooks.get_db] = lambda: db
        with TestClient(app) as browser:
            browser.subscription_id = sub.id
            yield browser


def subscription_for(client, response):
    return next(row for row in response.json() if row["id"] == client.subscription_id)


def headers(user, role):
    return {"Authorization": f"Bearer {access_token_for(user, role=role)}"}


def test_guest_cannot_list_subscriptions_or_deliveries(client):
    assert client.get("/api/v1/webhooks").status_code == 401
    assert client.get("/api/v1/webhooks/deliveries").status_code == 401


@pytest.mark.parametrize("role", ["viewer", "analyst"])
def test_non_admin_sees_redacted_subscription_inventory(client, role):
    token_role = "admin" if role == "viewer" else role
    h = headers(role, token_role)
    response = client.get("/api/v1/webhooks", headers=h)
    assert response.status_code == 200
    item = subscription_for(client, response)
    assert {k: item[k] for k in ("id", "event_type", "active")} == {
        "id": client.subscription_id, "event_type": "drift", "active": True
    }
    for forbidden in ("url", "hooks.example.invalid", "/private/path",
                      "tenant=", "fragment", SECRET):
        assert forbidden not in response.text
    assert response.headers["cache-control"] == "private, no-store"
    assert item["created_at"].endswith(("+00:00", "Z"))
    assert client.get("/api/v1/webhooks/deliveries", headers=h).status_code == 403


def test_admin_sees_address_without_secret_and_can_list_deliveries(client):
    h = headers("admin", "admin")
    response = client.get("/api/v1/webhooks", headers=h)
    assert response.status_code == 200
    assert subscription_for(client, response)["url"] == URL
    assert SECRET not in response.text
    assert response.headers["cache-control"] == "private, no-store"
    assert subscription_for(client, response)["created_at"] == "2026-12-17T12:30:45+00:00"

    deliveries = client.get("/api/v1/webhooks/deliveries", headers=h)
    assert deliveries.status_code == 200
    assert deliveries.json()[0]["subscription_id"] == client.subscription_id
    assert deliveries.headers["cache-control"] == "private, no-store"
    assert deliveries.json()[0]["created_at"] == "2026-12-17T12:30:45+00:00"


def test_specialist_sees_only_event_metadata(client, actor):
    from app.auth import create_access_token

    h = {"Authorization": f"Bearer {create_access_token(actor)}"}
    response = client.get("/api/v1/webhooks", headers=h)
    assert response.status_code == 200
    assert set(subscription_for(client, response)) == {"id", "active", "event_type", "created_at"}
    assert client.get("/api/v1/webhooks/deliveries", headers=h).status_code == 403
