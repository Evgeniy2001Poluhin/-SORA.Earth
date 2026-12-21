import { eligibilityNote, forecastQuery, modelKey, preciseNumber, readForecastJson, sameHistory, scaleProblem } from "./forecastData";
import { isUtcTimestamp } from "@/lib/formatSavedAt";
import { useState } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import {
  ComposedChart, Area, Line, XAxis, YAxis, CartesianGrid,
  Tooltip, ResponsiveContainer, ReferenceLine,
} from "recharts";
import "../map/map.css";
import "./forecast.css";
import { ForecastLegend, ForecastTooltip } from "./ForecastLegend";
import { axisLabel, bandLabel, historySpan, SERIES_SCOPE, type IntervalLevel } from "./forecastLabels";

type MetricsResponse = {
  [metric: string]: {
    [model: string]: {
      trained_at: string;
      // Nullable in `forecast_model_metrics`: the scheduler writes a success
      // row with no validation -- and so no errors and no test count -- when
      // the test split holds fewer than three points.
      mae: number | null;
      rmse: number | null;
      mape: number | null;
      r2_score: number | null;
      train_samples: number;
      test_samples: number | null;
      training_duration_sec: number;
    };
  };
};

const MODELS = ["ensemble", "prophet", "lstm"] as const;
const METRICS = [
  { value: "score", label: "ESG Score" },
  { value: "prob", label: "Success Prob · unvalidated" },
  { value: "co2_reduction", label: "CO₂ Reduction" },
] as const;

const MODEL_COLORS: Record<string, string> = {
  ensemble: "var(--fc-blue)",
  prophet: "var(--fc-prediction)",
  lstm: "var(--fc-amber)",
};

/**
 * Each band is named from the level its own response states, so the ensemble
 * (level null: it averages bounds built for different levels) is not labelled
 * with a level it does not have. The model name comes first because three bands
 * share one chart. Not "CI": no response carries a coverage figure to back that
 * word. Its `confidence` field is a grade, not a coverage (app/schemas.py,
 * `ForecastResponse`, lines 133-139).
 */
const bandName = (model: string, level: IntervalLevel) => `${model}: ${bandLabel(level)}`;

const MODEL_NAMES = {ensemble: "Ensemble", prophet: "Prophet", lstm: "LSTM"};
const HORIZONS = [14, 30, 60, 90, 180];
const HEADERS = ["Model", "MAE", "RMSE", "MAPE (%)", "R²", "Train / Test", "Run date (UTC)"];

// The scheduler writes datetime.utcnow() without a suffix. Honor explicit
// offsets and validate the wall time before Date can roll it into another day.
function utcRunDay(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d{1,6})?(Z|[+-]\d{2}:\d{2})?$/.exec(value);
  if (!match || !isUtcTimestamp(match[1] + "Z")) return null;
  const date = new Date(match[1] + (match[2] ?? "Z"));
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) return null;
  return date.toISOString().slice(0, 10);
}

function statistic(value: number | null) {
  if (value == null) return "—";
  return Math.abs(value) < 0.01 && value !== 0 ? String(Number(value.toPrecision(3))) : preciseNumber(value);
}

// These figures are historical diagnostics. The table has no link to the
// selected horizon, current training snapshot or independently verified outcomes.
function usable(row?: MetricsResponse[string][string]) {
  if (!row || !utcRunDay(row.trained_at) || !Number.isSafeInteger(row.train_samples) || row.train_samples < 1) return false;
  const errors = [row.mae, row.rmse, row.mape];
  if (row.test_samples === null) return errors.every(v => v === null) && row.r2_score === null;
  return Number.isSafeInteger(row.test_samples) && row.test_samples > 0
    && errors.every(v => v === null || (Number.isFinite(v) && v >= 0))
    && (row.rmse == null || row.mae == null || row.rmse + 1e-8 >= row.mae)
    && (row.r2_score === null || (row.test_samples > 1 && Number.isFinite(row.r2_score) && row.r2_score <= 1));
}

export default function ForecastComparePage() {
  const search = new URLSearchParams(window.location.search);
  const initialHorizon = Number(search.get("horizon"));
  const [horizon, setHorizon] = useState(HORIZONS.includes(initialHorizon) ? initialHorizon : 30);
  const [metric, setMetric] = useState<string>(METRICS.find(m => m.value === search.get("metric"))?.value ?? "score");
  const [showBands, setShowBands] = useState(true);
  const queries = useQueries({
    queries: MODELS.map(model => ({
      ...forecastQuery(horizon, model, metric),
      staleTime: 5 * 60 * 1000,
    })),
  });
  const metrics = useQuery({
    queryKey: ["forecast-metrics"],
    queryFn: async ({signal}) => {
      const results = await readForecastJson<MetricsResponse>("/forecast/metrics/latest", signal);
      if (!results || typeof results !== "object" || Array.isArray(results)) {
        throw new Error("Unusable model statistics");
      }
      return results;
    },
    staleTime: 10 * 60 * 1000,
    retry: false,
  });
  const isLoading = queries.some(q => q.isLoading);
  const hasError = queries.some(q => q.isError || q.isPaused);
  const waiting = isLoading || hasError;
  const first = waiting ? undefined : queries[0].data;
  const inconsistent = first && queries.some(q => !q.data || !sameHistory(first, q.data));
  const history = inconsistent ? undefined : first?.history;
  const lastHistoryDate = history?.at(-1)?.ds;
  const direct = MODELS.flatMap((model, idx) => {
    const data = queries[idx].data;
    if (!history || !data?.forecast.length || modelKey(data.model) !== model) return [];
    return [{model, data}];
  });
  // A single contributor is not another independent model to compare.
  const contributors = direct.find(f => f.model === "ensemble")?.data.metadata?.models_used;
  const repeated = contributors?.length === 1
    ? direct.find(f => f.model === modelKey(contributors[0]))?.model : undefined;
  const forecasts = repeated ? direct.filter(f => f.model !== "ensemble") : direct;
  const substitutions = MODELS.flatMap((model, idx) => {
    const data = queries[idx].data;
    if (!history || !data?.forecast.length || modelKey(data.model) === model) return [];
    return [MODEL_NAMES[model] + " returned " + data.model + "." + eligibilityNote(data)];
  });
  const combinedData = [
    ...(history ?? []).map(h => ({ds: h.ds, actual: h.y})),
    ...(forecasts[0]?.data.forecast ?? []).map((p, index) => {
      // All histories and the full contiguous horizon have been checked.
      const row: Record<string, string | number | number[]> = { ds: p.ds };
      for (const {model, data} of forecasts) {
        const f = data.forecast[index];
        row[model + "_yhat"] = f.yhat;
        row[model + "_band"] = [f.yhat_lower, f.yhat_upper];
      }
      return row;
    }),
  ];
  const yDomain = metric === "prob" ? [0, 1] : metric === "score" ? [0, 100] : undefined;
  const currentMetrics = metrics.isError || metrics.isPaused ? undefined : metrics.data?.[metric];
  const visible = MODELS.filter(model => currentMetrics && usable(currentMetrics[model]));
  const negative = visible.filter(model => (currentMetrics?.[model].r2_score ?? 0) < 0);
  const badMetrics = metrics.isError || metrics.isPaused ||
    (!!metrics.data && Object.hasOwn(metrics.data, metric) && (!currentMetrics || typeof currentMetrics !== "object"
      || Array.isArray(currentMetrics) || MODELS.some(model => Object.hasOwn(currentMetrics, model) && !usable(currentMetrics[model]))));

  return (
    <div className="map-page forecast-page">
      <header className="map-header">
        <div>
          <h1>Forecast Model Comparison</h1>
          <p className="muted">
            Forecasts use the same history and horizon. {SERIES_SCOPE}
            {history && <> {historySpan(history)}</>}
          </p>
        </div>
      </header>

      {/* Controls */}
      <div style={{ padding: 0, display: "flex", gap: 16, flexWrap: "wrap", alignItems: "center" }}>
        {/* Horizon */}
        <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
          {HORIZONS.map(h => (
            <button type="button" key={h} aria-pressed={h === horizon} onClick={() => setHorizon(h)}
              style={{
                padding: "5px 12px", borderRadius: 6, cursor: "pointer",
                background: h === horizon ? "var(--planet)" : "var(--bg-2)",
                border: "1px solid var(--line-2)", color: h === horizon ? "var(--fc-on-accent)" : "var(--text)", minHeight: 34, fontSize: 12,
              }}>
              {h}d
            </button>
          ))}
        </div>

        {/* Metric */}
        <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
          {METRICS.map(mt => (
            <button type="button" key={mt.value} aria-pressed={mt.value === metric} onClick={() => setMetric(mt.value)}
              style={{
                padding: "5px 12px", borderRadius: 6, cursor: "pointer",
                background: mt.value === metric ? "var(--planet)" : "var(--bg-2)",
                border: "1px solid var(--line-2)", color: mt.value === metric ? "var(--fc-on-accent)" : "var(--text)", minHeight: 34, fontSize: 12,
              }}>
              {mt.label}
            </button>
          ))}
        </div>

        {/* Toggle the nominal model bands */}
        <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, cursor: "pointer" }}>
          <input type="checkbox" checked={showBands} onChange={e => setShowBands(e.target.checked)} />
          Show {bandLabel(null)}
        </label>
      </div>

      {hasError && <div role="alert" className="forecast-note">
        {queries.map(q => scaleProblem(q.error)).find(Boolean) ?? "The selected forecasts could not be verified."}{" "}
        <button type="button" className="theme-toggle" disabled={queries.some(q => q.isFetching || q.isPaused)}
          onClick={() => queries.filter(q => q.isError).forEach(q => void q.refetch())}>Retry failed forecasts</button>
      </div>}
      {inconsistent && <div role="alert" className="forecast-note">
        The models returned different histories. A shared chart would be misleading.{" "}
        <button type="button" className="theme-toggle" disabled={queries.some(q => q.isFetching)}
          onClick={() => queries.forEach(q => void q.refetch())}>Refresh all forecasts</button>
      </div>}
      {(substitutions.length > 0 || repeated) && <p role="alert" className="forecast-note">
        {substitutions.length > 0 && <>{substitutions.join(" ")} Fallbacks are excluded from comparison.{" "}</>}
        {repeated && <>The ensemble used only {MODEL_NAMES[repeated]}, so it is not shown separately.</>}
        {forecasts.length < 2 && " At least two distinct results are needed."}
      </p>}
      {isLoading && <p className="muted" role="status">Loading forecasts…</p>}
      {history && !first?.forecast.length && (
        <p className="forecast-note">No forecast is available. At least three observed days are required.</p>
      )}
      {forecasts.length >= 2 && history && lastHistoryDate && <>
        <p className="forecast-caption">{forecasts.map(({model, data}) =>
          model === "ensemble" && data.metadata?.models_used?.length
            ? "Ensemble (" + data.metadata.models_used.join(" + ") + ")" : MODEL_NAMES[model]).join(" · ")}
          {" · "}{horizon} days ending {forecasts[0].data.forecast.at(-1)?.ds}
        </p>
        <div className="map-wrap">
          <div className="forecast-plot">
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={combinedData} margin={{ top: 10, right: 20, bottom: 10, left: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#2a2e33" />
              <XAxis
                dataKey="ds"
                tick={{ fontSize: 11, fill: "#9aa" }}
                minTickGap={50}
                tickFormatter={(v: string) => v.slice(5)}
              />
              <YAxis
                domain={yDomain}
                tick={{ fontSize: 11, fill: "#9aa" }}
                tickFormatter={(v: number) => axisLabel(v, metric)}
              />
              <Tooltip isAnimationActive={false} content={({active, label, coordinate}) => active
                ? <ForecastTooltip cursorY={coordinate?.y} day={label} showBands={showBands}
                    series={forecasts.map(({model, data}) => ({name: MODEL_NAMES[model], data}))} />
                : null} />
              {lastHistoryDate && (
                <ReferenceLine
                  x={lastHistoryDate}
                  stroke="var(--fc-history)"
                  strokeDasharray="4 4"
                />
              )}

              {showBands && forecasts.map(({model, data}) =>
                <Area isAnimationActive={false} key={model} dataKey={model + "_band"} stroke="none" fill={MODEL_COLORS[model]}
                  fillOpacity={0.1} name={bandName(MODEL_NAMES[model], data.metadata?.interval_level)}
                  connectNulls={false} />
              )}
              {/* History */}
              <Line isAnimationActive={false}
                dataKey="actual"
                stroke="var(--fc-history)"
                dot={false}
                strokeWidth={2}
                name="History"
                connectNulls={false}
              />

              {forecasts.map(({model}) =>
                <Line isAnimationActive={false} key={model} dataKey={model + "_yhat"} stroke={MODEL_COLORS[model]}
                  strokeDasharray={model === "ensemble" ? undefined : model === "prophet" ? "6 4" : "2 4"}
                  dot={false} strokeWidth={2} name={MODEL_NAMES[model]} connectNulls={false} />
              )}
            </ComposedChart>
          </ResponsiveContainer>
          </div>
          <ForecastLegend metric={metric} lastDay={lastHistoryDate} rows={[
            {label: "History", value: history.at(-1)!.y, color: "var(--fc-history)"},
            ...forecasts.map(({model, data}) => ({
              label: MODEL_NAMES[model], value: data.forecast.at(-1)!.yhat, color: MODEL_COLORS[model],
              band: showBands ? bandName(MODEL_NAMES[model], data.metadata?.interval_level) : undefined,
              detail: "Estimate for " + data.forecast.at(-1)!.ds,
            })),
          ]} />
        </div>
      </>}


      <section aria-label="Historical model checks">
        <h2 style={{fontSize: 18}}>Historical model checks</h2>
        <p className="forecast-caption">Each row comes from the latest successful run for that model. Dates and test samples can differ. These figures do not rank the current projections or validate project outcomes.</p>
        {badMetrics && <div role="alert" className="forecast-note">
          Some model statistics could not be verified.{" "}
          <button type="button" className="theme-toggle" disabled={metrics.isFetching} onClick={() => void metrics.refetch()}>Retry statistics</button>
        </div>}
        {metrics.isLoading && <p className="muted">Loading statistics…</p>}
        {!badMetrics && !metrics.isLoading && visible.length === 0 && <p className="muted">No historical checks for this metric.</p>}
        {currentMetrics && visible.length > 0 && <>
          <div className="forecast-metrics" tabIndex={0} role="region" aria-label="Model statistics">
            <table>
              <thead><tr>{HEADERS.map(t =>
                <th scope="col" key={t}>{t}</th>)}</tr></thead>
              <tbody>{visible.map(model => {
                const m = currentMetrics[model];
                const values = [
                  statistic(m.mae), statistic(m.rmse),
                  m.mape == null ? "—" : statistic(m.mape) + "%",
                  m.r2_score != null && m.r2_score < 1 && m.r2_score.toFixed(2) === "1.00"
                    ? String(m.r2_score) : statistic(m.r2_score),
                  m.train_samples + " / " + (m.test_samples ?? "—"), utcRunDay(m.trained_at),
                ];
                return <tr key={model}>
                  <td className={model === "lstm" ? "acronym" : undefined}>{model}</td>
                  {values.map((v, i) => <td data-label={HEADERS[i+1]} key={HEADERS[i+1]}>{v}</td>)}
                </tr>;
              })}</tbody>
            </table>
          </div>
          <p className="forecast-caption">MAE and RMSE use the original run’s scale. Archived runs do not specify units. MAPE is a percentage.
            A dash means no result was recorded. Train / Test counts calendar rows, which may include interpolated days.</p>
          {negative.length > 0 && <p className="forecast-note">
            Negative R² means the model did worse than predicting the mean of its test data.
            {negative.includes("ensemble") && ` The ensemble's test set has ${currentMetrics.ensemble.test_samples} samples.`}
          </p>}
        </>}
      </section>
    </div>
  );
}
