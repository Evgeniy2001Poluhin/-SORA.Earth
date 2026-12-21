import { activeWeights, eligibilityNote, forecastQuery, modelKey, valueLabel } from "./forecastData";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import {
  ComposedChart, Area, Line, XAxis, YAxis, CartesianGrid,
  Tooltip, ResponsiveContainer, ReferenceLine,
} from "recharts";
import "../map/map.css";
import "./forecast.css";
import { ForecastLegend } from "./ForecastLegend";
import { bandLabel, historySpan } from "./forecastLabels";

const MODELS = ["ensemble", "prophet", "lstm", "linear"] as const;
const METRICS = [
  { value: "score", label: "ESG Score" },
  { value: "prob", label: "Success Prob · unvalidated" },
  { value: "co2_reduction", label: "CO₂ Reduction" },
] as const;

const CONFIDENCE_COLOR: Record<string, string> = {
  high: "var(--fc-prediction)",
  medium: "var(--fc-amber)",
  low: "var(--coral)",
};

export default function ForecastPage() {
  const [horizon, setHorizon] = useState(30);
  const [model, setModel] = useState<string>("ensemble");
  const [metric, setMetric] = useState<string>("score");

  const query = useQuery(forecastQuery(horizon, model, metric));
  const { isLoading, error, isFetching, refetch } = query;
  const data = error || query.isPaused ? undefined : query.data;
  const hasForecast = !!data?.forecast.length;
  const fallback = hasForecast && data && modelKey(data.model) !== model;
  const weights = hasForecast && data && modelKey(data.model) === "ensemble" ? activeWeights(data.metadata) : null;

  const band = bandLabel(data?.metadata?.interval_level);

  const rows = data ? [
    ...data.history.map(h => ({
      ds: h.ds, actual: h.y, yhat: undefined as number | undefined,
      band: undefined as [number, number] | undefined,
    })),
    ...data.forecast.map(f => ({
      ds: f.ds, actual: undefined as number | undefined,
      yhat: f.yhat, band: [f.yhat_lower, f.yhat_upper] as [number, number],
    })),
  ] : [];

  const lastActual = data?.history.at(-1)?.y;
  const lastHistoryDate = data?.history.at(-1)?.ds;
  const lastForecast = data?.forecast.at(-1)?.yhat;
  const delta = lastActual != null && lastForecast != null ? lastForecast - lastActual : null;
  // `confidence` is `Optional[...] = None` in `ForecastResponse`, and both of
  // `/forecast`'s early returns -- no history, or under three points -- leave it
  // unset alongside an empty forecast. No forecast has no confidence; `?? "low"`
  // printed a grade for one that was never made.
  const confidence = data?.forecast.length && data.confidence && Object.hasOwn(CONFIDENCE_COLOR, data.confidence) ? data.confidence : null;
  const yDomain = metric === "prob" ? [0, 1] : metric === "score" ? [0, 100] : undefined;

  return (
    <div className="map-page forecast-page">
      <header className="map-header">
        <div>
          <h1>Forecast</h1>
          <p className="muted">
            Daily averages across shared evaluations. Individual project outcomes are outside this forecast.
            {data && <> {historySpan(data.history)}</>}
          </p>
          {fallback && <p className="forecast-note" role="status">Requested {model}. Showing {data.model} as a fallback.{eligibilityNote(data)}</p>}
          <p className="forecast-caption">
            {hasForecast && <>{data?.model} · {horizon} days ending {data?.forecast.at(-1)?.ds} · Confidence is a model grade. Accuracy has not been validated.</>}
            {isFetching && !isLoading && <span style={{ marginLeft: 8, opacity: 0.5 }}>updating…</span>}
          </p>
        </div>

        {data && (
          <div className="map-stats">
            <div className="stat">
              <b style={{ color: confidence ? CONFIDENCE_COLOR[confidence] : "var(--muted)" }}>
                {confidence ? confidence.toUpperCase() : "—"}
              </b>
              <em>confidence</em>
            </div>
            {delta !== null && (
              <div className="stat">
                <b>{delta >= 0 ? "+" : ""}{metric === "prob" ? (delta * 100).toFixed(1) + " pp" : valueLabel(delta, metric)}</b>
                <em>Δ {horizon}d</em>
              </div>
            )}
            {lastForecast !== undefined && (
              <div className="stat">
                <b>{valueLabel(lastForecast, metric)}</b>
                <em>+{horizon}d est</em>
              </div>
            )}
            {weights && <div className="stat forecast-weights">
              <b>{weights}</b><em>contributing models</em>
            </div>}
          </div>
        )}
      </header>

      {/* Controls */}
      <div style={{ padding: 0, display: "flex", gap: 16, flexWrap: "wrap", alignItems: "center", justifyContent: "space-between" }}>
        <div style={{ display: "flex", gap: 16, flexWrap: "wrap", alignItems: "center" }}>
        {/* Horizon */}
        <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
          {[14, 30, 60, 90, 180].map(h => (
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

        {/* Model */}
        <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
          {MODELS.map(m => (
            <button type="button" key={m} aria-pressed={m === model} onClick={() => setModel(m)}
              style={{
                padding: "5px 12px", borderRadius: 6, cursor: "pointer",
                background: m === model ? "var(--planet)" : "var(--bg-2)",
                border: "1px solid var(--line-2)", color: m === model ? "var(--fc-on-accent)" : "var(--text)", minHeight: 34, fontSize: 12,
                textTransform: "capitalize",
              }}>
              {m === "lstm" ? "LSTM" : m}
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
        </div>

        {/* Compare Models Link */}
        <Link to={`/forecast/compare?metric=${metric}&horizon=${horizon}`} style={{
          padding: "6px 14px",
          borderRadius: 6,
          background: "var(--planet)",
          color: "var(--fc-on-accent)",
          textDecoration: "none",
          fontSize: 12,
          fontWeight: 600,
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
          border: "none",
        }}>
          Compare Models
        </Link>
      </div>

      {/* Chart */}
      <div className="map-wrap">
        {isLoading && <p className="muted" style={{ textAlign: "center", padding: 40 }}>Loading forecast…</p>}
        {query.isPaused && <p role="status" className="forecast-note">Offline. Reconnect to load the forecast.</p>}
        {error && <div role="alert" style={{ textAlign: "center", padding: 24 }}>
          <p>Forecast unavailable. Check the data or try again.</p>
          <button className="theme-toggle" disabled={isFetching} onClick={() => void refetch()}>Retry</button>
        </div>}
        {data && data.forecast.length === 0 && (
          <p className="muted" style={{ textAlign: "center", padding: 40 }}>
            No projection is available. At least three observed days are required.
          </p>
        )}
        {data && data.forecast.length > 0 && lastHistoryDate && lastActual != null && lastForecast != null && (
          <>
          <div className="forecast-plot">
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={rows} margin={{ top: 10, right: 20, bottom: 10, left: 0 }}>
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
                tickFormatter={(v: number) => metric === "prob" ? `${(v * 100).toFixed(0)}%` : String(v)}
              />
              <Tooltip
                contentStyle={{ background: "#15181b", border: "1px solid #2a2e33", borderRadius: 8 }}
                labelFormatter={(l) => `Date: ${l}`}
                formatter={(value: unknown, name: unknown) => {
                  const label = String(name ?? "");
                  if (label === band && Array.isArray(value))
                    return [`${valueLabel(Number(value[0]), metric)} — ${valueLabel(Number(value[1]), metric)}`, label];
                  if (typeof value === "number") return [valueLabel(value, metric, 3), label];
                  return [String(value ?? ""), label];
                }}
              />
              {lastHistoryDate && (
                <ReferenceLine
                  x={lastHistoryDate}
                  stroke="var(--fc-history)"
                  strokeDasharray="4 4"
                />
              )}
              <Area isAnimationActive={false}
                dataKey="band"
                stroke="none"
                fill="var(--fc-prediction)"
                fillOpacity={0.12}
                name={band}
                connectNulls={false}
              />
              <Line isAnimationActive={false}
                dataKey="actual"
                stroke="var(--fc-history)"
                dot={false}
                strokeWidth={2}
                name="History"
                connectNulls={false}
              />
              <Line isAnimationActive={false}
                dataKey="yhat"
                stroke="var(--fc-prediction)"
                strokeDasharray="6 4"
                dot={false}
                strokeWidth={2}
                name="Forecast"
                connectNulls={false}
              />
            </ComposedChart>
          </ResponsiveContainer>
          </div>
          <ForecastLegend metric={metric} lastDay={lastHistoryDate} rows={[
            {label: "History", value: lastActual, color: "var(--fc-history)"},
            {label: "Forecast", value: lastForecast, color: "var(--fc-prediction)", band,
              detail: "Estimate for " + data.forecast.at(-1)!.ds},
          ]} />
          </>
        )}
      </div>

      {/* Metadata */}
      {hasForecast && data?.metadata && (
        <div className="forecast-caption forecast-details">
          {data.metadata.mc_samples && <span>MC samples {data.metadata.mc_samples}</span>}
          {/* avg_ci_width is upper minus lower over the horizon (lstm.py, prophet.py):
              the full width, and not symmetric about yhat for lstm's percentile band,
              so it is shown as a width, not as a plus-or-minus. */}
          {data.metadata.avg_ci_width != null && (
            <span>Avg interval width before adjustments (upper − lower) {data.metadata.avg_ci_width.toFixed(3)}</span>
          )}
          {data.metadata.slope_per_day != null && <span>Daily slope {data.metadata.slope_per_day.toFixed(4)}</span>}
          {!weights && data.metadata.models_used?.length ? <span>Models used · {data.metadata.models_used.join(", ")}</span> : null}
          {data.metadata.autoregressive === true && <span>Autoregressive</span>}
        </div>
      )}
    </div>
  );
}
