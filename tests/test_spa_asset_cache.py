"""Browser reuse of fingerprinted SPA files must not exempt network requests."""
from collections import OrderedDict

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.rate_limit import SlowAPIMiddleware, rate_limiter
from app.spa_assets import SpaAssets


@pytest.fixture
def client(tmp_path, monkeypatch):
    for filename in ("HistoryPage-DfiOnCbQ.css", "vendor-router-7z_c-FcZ.js",
                     "other.css", "index.html", "history-12345678.js.map", "app-1234567.js"):
        (tmp_path / filename).write_text("public bundle")
    app = FastAPI()
    app.mount("/assets", SpaAssets(directory=tmp_path))
    monkeypatch.setattr(rate_limiter, "max_requests", 3)
    monkeypatch.setattr(rate_limiter, "requests", OrderedDict())
    app.add_middleware(SlowAPIMiddleware)
    with TestClient(app) as session:
        yield session


@pytest.mark.parametrize("filename", ["HistoryPage-DfiOnCbQ.css", "vendor-router-7z_c-FcZ.js"])
def test_repeat_navigation_can_reuse_a_versioned_bundle(client, filename):
    url = "/assets/" + filename
    first = client.get(url)
    assert first.status_code == 200
    assert first.headers.get("cache-control") == "private, max-age=3600, immutable"
    revalidated = client.get(url, headers={"If-None-Match": first.headers["etag"]})
    assert revalidated.status_code == 304
    assert revalidated.headers["cache-control"] == first.headers["cache-control"]
    assert client.head(url).status_code == 200
    refused = client.get(url)
    assert refused.status_code == 429
    assert "immutable" not in refused.headers.get("cache-control", "")


@pytest.mark.parametrize("filename", ["other.css", "index.html", "app-1234567.js", "history-12345678.js.map"])
def test_other_files_do_not_get_the_bundle_policy(client, filename):
    result = client.get("/assets/" + filename)
    assert result.status_code == 200
    assert "immutable" not in result.headers.get("cache-control", "")


def test_missing_asset_is_not_cached_as_an_immutable_result(client):
    result = client.get("/assets/missing-12345678.js")
    assert result.status_code == 404
    assert "immutable" not in result.headers.get("cache-control", "")
