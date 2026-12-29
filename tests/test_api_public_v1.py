# tests/test_api_public_v1.py

from typing import Dict, Any
from io import BytesIO

import pytest
from pypdf import PdfReader
from tests._auth_tokens import access_token_for


PROJECT: Dict[str, Any] = {
    "name": "Solar Farm Alpha",
    "budget": 1000000,
    "co2_reduction": 50,
    "social_impact": 7,
    "duration_months": 24,
    "region": "Germany",
}


def test_evaluate_and_history_flow(client, make_account):
    """Сохранённая оценка читается обратно её владельцем.

    Анонимный POST /evaluate больше ничего не сохраняет: сохранение -- это
    `?save=true` от specialist или admin, и запись принадлежит ему. Поэтому
    поток проверяется от имени специалиста, а не по общей истории viewer.

    Проверка идёт по дельте и по id, а не по «хотя бы одна»: набор не
    изолирован по базе между тестами.
    """
    owner = make_account(prefix="flow")
    headers = {"Authorization": f"Bearer {access_token_for(owner.username)}"}

    before = client.get("/api/v1/history", headers=headers)
    assert before.status_code == 200
    total_before = before.json()["total"]

    resp = client.post("/api/v1/evaluate?save=true", json=PROJECT, headers=headers)
    assert resp.status_code == 201
    data = resp.json()
    assert "total_score" in data
    assert "risk_level" in data
    assert "success_probability" in data
    assert data["saved"] is True

    hist = client.get("/api/v1/history", headers=headers)
    assert hist.status_code == 200
    page = hist.json()

    assert page["total"] == total_before + 1, (
        f"{total_before} -> {page['total']}: оценка не доехала до истории"
    )
    assert page["items"], "total вырос, а страница пуста"
    assert page["items"][0]["id"] == data["evaluation_id"]
    assert page["items"][0]["total_score"] == pytest.approx(data["total_score"]), (
        "первая запись страницы — не та оценка, которую только что сделали "
        "(порядок по created_at desc)"
    )


def test_countries_and_benchmarks(client):
    # 1) Список стран
    resp = client.get("/api/v1/countries")
    assert resp.status_code == 200
    countries = resp.json()
    assert isinstance(countries, dict)
    assert len(countries) > 0

    country_name = next(iter(countries.keys()))
    assert isinstance(country_name, str)
    assert country_name

    # 2) Бенчмарк по стране
    bench = client.get(f"/api/v1/analytics/country-benchmark/{country_name}")
    assert bench.status_code == 200
    bench_data = bench.json()
    assert isinstance(bench_data, dict)
    assert bench_data  # не пустой dict

    # 3) Рейтинг стран
    ranking = client.get("/api/v1/analytics/country-ranking")
    assert ranking.status_code == 200
    ranking_data = ranking.json()
    assert isinstance(ranking_data, dict)
    assert "data" in ranking_data
    assert isinstance(ranking_data["data"], list)
    assert ranking_data["data"]


def test_predict_and_uncertainty(client):
    # базовый predict
    base = client.post("/api/v1/predict", json=PROJECT)
    assert base.status_code == 200
    base_data = base.json()
    assert "prediction" in base_data or "score" in base_data

    # predict с интервалами
    unc = client.post("/api/v1/predict/uncertainty", json=PROJECT)
    assert unc.status_code == 200
    unc_data = unc.json()
    # допускаем любые названия полей, но проверяем структуру
    assert isinstance(unc_data, dict)
    assert unc_data


def test_what_if_scenarios(client):
    payload = {
        "project": PROJECT,
        "scenarios": [
            {"delta_budget": 0.1},
            {"delta_budget": -0.1},
        ],
    }
    resp = client.post("/api/v1/what-if", json=payload)
    assert resp.status_code == 200
    data = resp.json()
    assert isinstance(data, dict)
    assert "base" in data
    assert any(k != "base" for k in data.keys())


def test_trends_and_prediction_history(client):
    trends = client.get("/api/v1/trends")
    assert trends.status_code == 200
    # допускаем разный формат (list/dict), главное — не 500

    token = access_token_for("viewer")
    hist = client.get("/api/v1/predictions/history", headers={"Authorization": f"Bearer {token}"})
    assert hist.status_code == 200
    h_data = hist.json()
    assert isinstance(h_data, list)


# The xfail here read "csv export endpoint returns 404 - implementation
# pending". Both routes exist: app/api/evaluate.py:287 and
# app/api/predict.py:233. The marker outlived the gap it described.
def test_export_csv_endpoints(client):
    token = access_token_for("viewer")
    headers = {"Authorization": f"Bearer {token}"}

    # общий экспорт
    r1 = client.get("/api/v1/export/csv", headers=headers)
    assert r1.status_code in (200, 204)
    if r1.status_code == 200:
        assert "text/csv" in r1.headers.get("content-type", "")

    # экспорт prediction log
    r2 = client.get("/api/v1/predictions/export/csv", headers=headers)
    assert r2.status_code in (200, 204)
    if r2.status_code == 200:
        assert "text/csv" in r2.headers.get("content-type", "")


def test_report_pdf_generation(client):
    pilot = {
        "name": "Пилот Север", "budget": 12345.25, "co2_reduction": 0,
        "social_impact": 7, "duration_months": 24, "region": "France",
    }
    card = client.post("/api/v1/evaluate", json=pilot).json()
    assert card["saved"] is False
    for payload in (pilot, {"project": pilot}):
        resp = client.post("/api/v1/report/pdf", json=payload)
        assert resp.status_code == 200
        assert "application/pdf" in resp.headers.get("content-type", "")
        assert "attachment" in resp.headers.get("content-disposition", "")
        assert resp.headers.get("cache-control") == "private, no-store"
        text = " ".join(page.extract_text() or "" for page in PdfReader(BytesIO(resp.content)).pages)
        assert "Пилот Север" in text
        assert "12345.25" in text.replace(",", "")
        assert "0 tons/year" in text
        assert "France" in text
        assert "unvalidated" in text.lower()
        assert "Category unspecified" in text
        advice = next(line for line in card["recommendations"] if line.startswith("Budget $12,345.25."))
        assert advice in " ".join(text.split())
        assert "cost per unit of benefit" in advice
        assert "Increase budget" not in text
        assert "Approximate points after duration adjustment" in text
        assert "Check cost effectiveness separately." in " ".join(text.split())
        assert card["risk_level"] in text
        assert f"{card['total_score']}/100" in text
        assert f"{card['success_probability']:.2f}%" in text
        assert card["model_identity"] in text

    invalid_payloads = (
        {"project": pilot, "budget": "PRIVATE-VALUE"},
        {"project": [pilot]},
        {**pilot, "social_impact": "PRIVATE-VALUE", "social_impact_score": 7},
    )
    for payload in invalid_payloads:
        resp = client.post("/api/v1/report/pdf", json=payload)
        assert resp.status_code == 422
        assert "PRIVATE-VALUE" not in resp.text


@pytest.mark.parametrize("changes", [
    {"project": PROJECT, "country": "France"},
    {"project": []}, {"project": {}}, {"projects": [PROJECT]},
    {**PROJECT, "budget_usd": 12345}, {**PROJECT, "budget": True},
    {**PROJECT, "gdp_per_capita": 20000}, {**PROJECT, "population_density": 1},
    {**PROJECT, "project_name": "PRIVATE-VALUE"}, {**PROJECT, "name": "PRIVATE-VALUE漢"},
])
def test_report_pdf_refuses_ambiguous_or_unprintable_project(client, changes):
    response = client.post("/api/v1/report/pdf", json=changes)
    assert response.status_code == 422
    assert "PRIVATE-VALUE" not in response.text


def test_report_pdf_keeps_card_risk_and_never_spools_a_private_file(client, monkeypatch, tmp_path):
    import tempfile
    import app.main as main

    original = main.calculate_esg

    def known_result(*args, **kwargs):
        # The old PDF changed this valid Medium rating to Low at 70 points.
        result = original(*args, **kwargs)
        result.update(total_score=72.5, risk_level="Medium", success_probability=63.25)
        return result

    monkeypatch.setattr(main, "calculate_esg", known_result)
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    payload = {
        "project_name": "Nord <A> & B", "country": "Germany", "budget_usd": 30123.75,
        "co2_reduction_tons_per_year": 0.25, "social_impact_score": 8.5,
        "project_duration_months": 49,
    }
    response = client.post("/api/v1/report/pdf", json=payload)
    assert response.status_code == 200
    assert not list(tmp_path.glob("*.pdf"))
    assert "Nord" not in response.headers["content-disposition"]
    pdf = PdfReader(BytesIO(response.content))
    text = " ".join(" ".join(page.extract_text() for page in pdf.pages).split())
    for item in ("Nord <A> & B", "30,123.75", "0.25 tons/year", "8.5/10", "49 months",
                 "72.5", "Medium", "63.25%", "0.9", "sora-esg-project-v1"):
        assert item in text
    assert "Prediction: Success" not in text and "Prediction: Fail" not in text


def test_report_pdf_requires_a_complete_model_snapshot(client, monkeypatch):
    import app.main as main
    monkeypatch.setattr(main, "champion", None)
    response = client.post("/api/v1/report/pdf", json=PROJECT)
    assert response.status_code == 503
    assert response.headers["cache-control"] == "private, no-store"


def test_health_ready_ping(client):
    for path in ("/api/v1/health", "/api/v1/ready", "/api/v1/ping"):
        resp = client.get(path)
        assert resp.status_code == 200
        # форма ответа может быть любой (string/json), главное — живой сервис
