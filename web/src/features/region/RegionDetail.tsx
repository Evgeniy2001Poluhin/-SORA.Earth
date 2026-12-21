import { useEffect, useState, type CSSProperties } from "react";
import { useParams, useLocation, Link } from "react-router-dom";
import "./region-detail.css";
import { ReadTimeoutError, withReadDeadline } from "@/api/client";
import { ScoreKindNote, StaleNote } from "@/features/map/ProvenanceNotes";
import { esgColor } from "@/features/map/regionScale";
import { detailSourcesText, regionSourceName, regionTimestamp } from "@/features/map/regionProvenance";

import { indicatorLabel, validRegionDetail, type Input, type RegionDetailData } from "./regionData";

const UNIT_LABELS: Record<string, string> = {
  "%": "%",
  "RUB": "₽",
  "years": "лет",
  "0-100": "из 100",
};

function formatValue(value: number, unit: string | null): string {
  const number = value.toLocaleString("ru-RU", { maximumFractionDigits: 2 });
  return unit ? `${number} ${UNIT_LABELS[unit] ?? unit}` : number;
}

function formatPeriod(input: Input): string {
  if (input.missing) return "-";
  if (input.temporal_kind === "period" && input.period_start && input.period_end) {
    // The period bounds are midnight UTC: read the year in UTC, or a viewer
    // west of Greenwich sees 2024-01-01 as 2023.
    const start = new Date(input.period_start).getUTCFullYear();
    const end = new Date(input.period_end).getUTCFullYear();
    return start === end ? String(start) : `${start}-${end}`;
  }
  if (input.temporal_kind === "not_applicable") {
    return "без периода";
  }
  return "-";
}

export default function RegionDetail() {
  const { code = "" } = useParams();
  return <Region key={code} code={code} />;
}

function Region({ code }: { code: string }) {
  const { state } = useLocation();
  const back = <Link to="/map" className="rd-back" replace
    state={{ regionCode: code, regionMode: state?.regionMode === "population" ? "population" : "esg" }}>
    ← К карте
  </Link>;
  const [data, setData] = useState<RegionDetailData | null>(null);
  const [err, setErr] = useState<"absent" | "unavailable" | "timeout" | null>(null);
  const [attempt, retry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    withReadDeadline(controller.signal, "Regional details timed out.", async signal => {
      const r = await fetch("/api/v1/map/russia/" + encodeURIComponent(code), { signal, cache: "no-store" });
      if (r.status === 404) return null;
      if (r.status !== 200 || r.headers.has("content-range")) throw new Error();
      const d = await r.json();
      if (d?.error === "region not found" && d.region_code === code) return null;
      if (d?.error || d?.detail || !validRegionDetail(d, code)) throw new Error();
      return d as RegionDetailData;
    })
      .then(d => {
        if (controller.signal.aborted) return;
        if (d === null) setErr("absent");
        else setData(d);
      })
      .catch(error => {
        if (!controller.signal.aborted) setErr(error instanceof ReadTimeoutError ? "timeout" : "unavailable");
      });
    return () => controller.abort();
  }, [code, attempt]);

  if (err) return <div className="rd-page">
    {back}
    <p role="alert">{err === "absent" ? "Регион не найден · " + code
      : err === "timeout" ? "Время ожидания данных региона истекло. Повторите загрузку или вернитесь к карте."
      : "Не удалось загрузить данные региона."}</p>
    {err !== "absent" && <button type="button" className="rd-retry" onClick={() => { setErr(null); retry(n => n+1); }}>Повторить</button>}
  </div>;
  if (!data) return <div className="rd-page">
    {back}
    <p role="status">Загружаем данные региона {code}…</p>
  </div>;

  const esg = data.esg;
  const inputs = data.inputs;
  const present = inputs?.filter(input => !input.missing);
  // Snapshot and latest measurements are independent reads. Even when
  // timestamps look compatible the API doesn't bind the two revisions.
  // regional_esg_snapshot aliases updated_at as computed_at. Equal
  // recomputations keep this timestamp, so it cannot date the last run.
  const changedAt = esg && data.computed_at ? Date.parse(data.computed_at) : null;
  const later = changedAt != null && present?.some(input =>
    input.delivered_at && Date.parse(input.delivered_at) > changedAt);
  const kpis = esg ? [
    { label: "Индекс ESG", v: esg.score },
    { label: "E · Экология", v: esg.e_score },
    { label: "S · Общество", v: esg.s_score },
    { label: "G · Управление", v: esg.g_score },
  ] : [];

  return (
    <div className="rd-page">
      {back}
      <h1 className="rd-title">
        {data.region.name}
        <span className="code">{data.region.code}</span>
      </h1>
      <div className="rd-meta">
        {data.region.capital && <span>Столица <b>{data.region.capital}</b></span>}
        {data.region.district && <span>Округ <b>{data.region.district}</b></span>}
        {data.region.population != null && data.region.population > 0 && <span>Население (справочно) <b>{data.region.population.toLocaleString("ru-RU")}</b></span>}
      </div>

      {esg ? <>
        <ScoreKindNote scoreKind={data.score_kind} scoreVintage={data.score_vintage} />
        <StaleNote staleSince={data.stale_since} />
      </> : (
        <div className="rd-empty" role="status">
          <strong>Оценка ESG пока недоступна</strong>
          <p>Для этого региона нет подтверждённого расчёта. Ниже показано, какие исходные данные удалось получить.</p>
        </div>
      )}

      {esg && (
        <div className="rd-kpis">
          {kpis.map(k => (
            <div key={k.label} className="rd-card" style={{ "--score-color": esgColor(k.v) } as CSSProperties}>
              <div className="label">{k.label}</div>
              <div className="value">{k.v.toFixed(1)}</div>
            </div>
          ))}
        </div>
      )}

      {esg && (data.model_version || data.computed_at) && <div className="rd-footer">
        {[data.model_version && "Модель " + data.model_version, data.computed_at && "Последнее изменение оценки · " + regionTimestamp(data.computed_at)].filter(Boolean).join(" · ")}
      </div>}

      <h2 className="rd-section-title">Данные региона</h2>
      <div className="rd-row">
        <div>
          <div className="label">Источники с данными</div>
          <strong>{detailSourcesText(inputs, data.sources_used) ?? "Нет сведений"}</strong>
        </div>
        <div>
          <div className="label">Показатели со значениями</div>
          <strong>{inputs && present ? `${present.length} из ${inputs.length}` : "Неизвестно"}</strong>
        </div>
        {(data.sources_used.length > 0 || data.sources_missing.length > 0) && (
          <div className="rd-chips">
            {data.sources_used.map(s => <span key={s} className="rd-chip used">{s}</span>)}
            {data.sources_missing.map(s => <span key={s} className="rd-chip missing">Нет данных · {s}</span>)}
          </div>
        )}
      </div>

      {esg && inputs && <p className={later ? "rd-caution" : "rd-context"}>
        {later && <strong>Некоторые показатели поступили после изменения оценки. </strong>}
        Здесь показаны последние доступные значения. Состав данных на момент расчёта не подтверждён.
      </p>}
      <div className="rd-table-wrap" tabIndex={0} role="region" aria-label="Исходные показатели">
        <table className="rd-table">
          <thead>
            <tr>
              <th>Показатель</th>
              <th className="num">Значение</th>
              <th>Источник</th>
              <th>Период</th>
              <th>Получено (UTC)</th>
            </tr>
          </thead>
          <tbody>
            {data.inputs == null && (
              <tr>
                <td colSpan={5} className="muted">Входные данные недоступны: сервер не смог их прочитать</td>
              </tr>
            )}
            {data.inputs && data.inputs.map((inp, i) => (
              <tr key={i}>
                <td>{indicatorLabel(inp)}</td>
                <td className="num">
                  {inp.missing || inp.value == null
                    ? <span className="muted">нет данных</span>
                    : formatValue(inp.value, inp.unit)}
                </td>
                <td className="muted" data-label="Источник">{regionSourceName(inp.source)}</td>
                <td className="muted" data-label="Период" data-empty={formatPeriod(inp) === "-"}>{formatPeriod(inp)}</td>
                <td className="muted" data-label="Получено (UTC)" data-empty={inp.missing || !inp.delivered_at}>
                  {!inp.missing && inp.delivered_at ? new Date(inp.delivered_at).toLocaleDateString("ru-RU", {timeZone:"UTC"}) : "-"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

    </div>
  );
}
