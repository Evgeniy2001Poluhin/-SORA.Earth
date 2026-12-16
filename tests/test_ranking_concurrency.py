"""A ranking may run alongside other requests and keeps its serving model."""
import asyncio
from dataclasses import replace
from threading import Event

import httpx

from app import main


def test_ranking_yields_to_health_and_keeps_model_across_reload(monkeypatch):
    captured = main.champion
    replacement = replace(captured, model=object())
    started, release, waited_too_long = Event(), Event(), Event()
    snapshots = []
    fields = {
        "total_score": 65.0,
        "environment_score": 67.0,
        "social_score": 65.0,
        "economic_score": 62.0,
        "success_probability": 51.0,
        "risk_level": "Medium",
    }

    def calculate(project, region, *, model_snapshot=None):
        snapshots.append(model_snapshot)
        if len(snapshots) == 1:
            started.set()
            if not release.wait(2):
                waited_too_long.set()
        return fields

    monkeypatch.setattr(main, "calculate_esg", calculate)

    async def drive():
        transport = httpx.ASGITransport(app=main.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            ranking = asyncio.create_task(client.post(
                "/api/v1/evaluate/ranking",
                json={"country": "Germany", "budget": 100000},
            ))
            try:
                assert await asyncio.to_thread(started.wait, 2)
                health = await client.get("/health")
                assert health.status_code == 200
                assert not waited_too_long.is_set(), "ranking blocked the event loop until the score was released"
                assert not ranking.done()
                monkeypatch.setattr(main, "champion", replacement)
            finally:
                release.set()
                response = await ranking

        assert response.status_code == 200, response.text
        assert response.json()["count"] == len(main.COUNTRIES)
        assert len(snapshots) == len(main.COUNTRIES)
        assert all(snapshot is captured for snapshot in snapshots)

    asyncio.run(drive())
