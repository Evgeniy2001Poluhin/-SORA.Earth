import { ApiError, apiStream, IncompleteResponseError } from "@/api/client";
import { modelShare } from "@/lib/format";
import { session } from "@/lib/session";

export type ForecastResponse = {
  history: { ds: string; y: number; is_observed?: boolean | null }[];
  forecast: { ds: string; yhat: number; yhat_lower: number; yhat_upper: number }[];
  model: string;
  metric: string;
  confidence?: "high" | "medium" | "low" | null;
  metadata?: {
    weights?: Record<string, number>;
    models_used?: string[];
    total_weight?: number;
    lstm_min_observations?: number;
    mc_samples?: number;
    avg_ci_width?: number;
    slope_per_day?: number;
    autoregressive?: boolean;
    interval_level?: number | null;
  } | null;
};

export function scaleProblem(error: unknown) {
  return error instanceof ApiError && error.status === 503 && error.reasonCode === "invalid_forecast_scale"
    ? "Shared inputs are outside the expected range. Choose another metric or retry after the source is corrected."
    : null;
}

export function modelKey(name: string) {
  return /^(linear-trend|lineartrend)$/i.test(name) ? "linear" : name.toLowerCase();
}

export async function readForecastJson<T>(path: string, signal: AbortSignal): Promise<T> {
  const { res, epoch } = await apiStream(path, { cache: "no-store", signal });
  if (res.status !== 200 || res.headers.has("Content-Range")) {
    void res.body?.cancel().catch(() => undefined);
    throw new IncompleteResponseError("Incomplete forecast");
  }
  const value = await res.json();
  session.assertCurrent(epoch);
  return value;
}

export function validDay(ds: string) {
  if (typeof ds !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(ds)) return false;
  const date = new Date(ds);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === ds;
}

const fallbacks: Record<string, string[]> = {
  linear: ["linear"], prophet: ["prophet", "linear"],
  lstm: ["lstm", "prophet", "linear"], ensemble: ["ensemble", "prophet", "linear"],
};

export function forecastQuery(horizon: number, model: string, metric: string) {
  return {
    queryKey: ["forecast", horizon, model, metric],
    retry: false,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const data = await readForecastJson<ForecastResponse>(
        `/forecast?horizon=${horizon}&metric=${metric}&model=${model}`, signal,
      );
      return checkedSeries(data, horizon, model, metric);
    },
  };
}

/** A date must match its calendar position, including the history/forecast boundary. */
function checkedSeries(data: ForecastResponse, horizon: number, model: string, metric: string) {
  const max = metric === "prob" ? 1 : metric === "score" ? 100 : Infinity;
  const inRange = (v: number) => Number.isFinite(v) && v >= 0 && v <= max;
  let previous: number | undefined;
  const next = (ds: string) => {
    if (!validDay(ds)) return false;
    const time = Date.parse(ds);
    if (previous !== undefined && time - previous !== 86_400_000) return false;
    previous = time;
    return true;
  };
  const meta = data?.metadata;
  if (data?.metric !== metric || typeof data.model !== "string" || !fallbacks[model].includes(modelKey(data.model))
    || !Array.isArray(data.history) || !Array.isArray(data.forecast)
    || !data.history.every(p => p && next(p.ds) && inRange(p.y) && (p.is_observed == null || typeof p.is_observed === "boolean"))
    || data.history[0]?.is_observed === false || data.history.at(-1)?.is_observed === false
    || !data.forecast.every(p => p && next(p.ds) && [p.yhat, p.yhat_lower, p.yhat_upper].every(inRange) && p.yhat_lower <= p.yhat_upper)
    || (data.confidence != null && !["low", "medium", "high"].includes(data.confidence))
    || (meta != null && (typeof meta !== "object" || Array.isArray(meta)))
    || (meta?.models_used != null && (modelKey(data.model) !== "ensemble" || !Array.isArray(meta.models_used)
      || !meta.models_used.every(v => typeof v === "string") || !activeWeights(meta)))
    || (meta?.total_weight != null && meta.models_used == null)
    || (meta?.avg_ci_width != null && (!Number.isFinite(meta.avg_ci_width) || meta.avg_ci_width < 0))
    || (meta?.slope_per_day != null && !Number.isFinite(meta.slope_per_day))
    || (meta?.mc_samples != null && (!Number.isSafeInteger(meta.mc_samples) || meta.mc_samples < 1))) {
    throw new IncompleteResponseError("Cannot verify forecast data.");
  }
  // Legacy responses have no provenance at all. A partially labelled series
  // cannot support a reliable count, so do not fill its gaps by assumption.
  const labelled = data.history.filter(p => p.is_observed != null).length;
  const observed = labelled ? data.history.filter(p => p.is_observed).length : data.history.length;
  const required = meta?.lstm_min_observations;
  if ((labelled > 0 && labelled !== data.history.length)
    || data.forecast.length !== (observed >= 3 ? horizon : 0)
    || (required != null && (!Number.isSafeInteger(required) || required <= observed
      || !labelled || model !== "lstm" || modelKey(data.model) === "lstm" || !data.forecast.length))) {
    throw new IncompleteResponseError("Cannot verify observation count.");
  }
  return data;
}

export function eligibilityNote(data: ForecastResponse) {
  const minimum = data.metadata?.lstm_min_observations;
  return minimum ? " LSTM requires " + minimum + " observed days. Interpolated days do not count." : "";
}

export function sameHistory(a: ForecastResponse, b: ForecastResponse) {
  return a.history.length === b.history.length && a.history.every((p, i) => {
    const other = b.history[i];
    return p.ds === other.ds && p.y === other.y && p.is_observed === other.is_observed;
  });
}

// The ensemble renormalizes over contributors that returned predictions.
// Its configured weights can still include a model that failed to predict.
export function activeWeights(meta: ForecastResponse["metadata"]) {
  const models = meta?.models_used;
  const weights = meta?.weights;
  if (!models?.length || !weights || typeof weights !== "object" || Array.isArray(weights)) return null;
  if (!Object.entries(weights).every(([key, weight]) =>
    ["prophet", "linear", "lstm"].includes(key) && Number.isFinite(weight) && weight >= 0 && weight <= 1
  ) || Object.values(weights).reduce((sum, w) => sum + w, 0) > 1 + 1e-9) return null;
  const keys = models.map(modelKey);
  if (new Set(keys).size !== models.length || !keys.every(key =>
    ["prophet", "linear", "lstm"].includes(key) && Number.isFinite(weights[key]) && weights[key] > 0 && weights[key] <= 1
  )) return null;
  const total = keys.reduce((sum, key) => sum + weights[key], 0);
  if (meta.total_weight == null || !Number.isFinite(meta.total_weight) || meta.total_weight <= 0
    || Math.abs(meta.total_weight - total) > total * 1e-9) return null;
  return models.map((name, i) => {
    const fraction = weights[keys[i]] / total;
    // The sum can round to the largest weight when the other one is tiny.
    const share = fraction === 1 && keys.length > 1 ? ">99.99%" : modelShare(fraction);
    return name + " " + share;
  }).join(" · ");
}

// The API sends daily values to three decimals. Do not lose that third
// digit in a change, or turn a nonzero measurement into positive/negative zero.
export function preciseNumber(value: number, digits = 2) {
  const rounded = value.toFixed(digits);
  if (value !== 0 && Number(rounded) === 0) return Number(value.toPrecision(3)).toString();
  return rounded;
}

export function changeLabel(value: number, metric: string, digits?: number) {
  if (metric === "prob") return preciseNumber(value * 100, digits ?? 1) + " pp";
  return valueLabel(value, metric, digits);
}

export function valueLabel(value: number, metric: string, digits = 2) {
  if (metric === "prob") return (value * 100).toFixed(1) + "%";
  const precision = digits === 2 && value.toFixed(3).at(-1) !== "0" ? 3 : digits;
  return preciseNumber(value, precision) + (metric === "co2_reduction" ? " t/yr" : "");
}
