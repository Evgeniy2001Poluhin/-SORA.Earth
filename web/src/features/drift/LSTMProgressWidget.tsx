import { useQuery } from "@tanstack/react-query";
import { api } from "@/api/client";

/** Old `active` counts dense rows, not fitted membership. Never use it as a
 * fallback for the explicit nullable membership field, including on old APIs. */
type LSTMStatus = {
  status: "ok";
  samples: number;
  threshold: number;
  observed_samples?: number;
  eligible_for_training?: boolean;
  observations_remaining?: number;
  lstm_in_ensemble?: boolean | null;
  models_active?: string[];
  weights?: Record<string, number>;
  reason_code?: string | null;
};

const count = (v: unknown): number | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
function share(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) return "unknown";
  // A positive weight means participation. Reserve 0% and 100% for exact endpoints.
  if (value > 0 && value < 0.0001) return "<0.01%";
  if (value < 1 && value > 0.9999) return ">99.99%";
  return `${Number((value * 100).toFixed(2))}%`;
}

// The API reports observed points separately from dense series rows. Fitted
// models can include a zero-weight fallback (Linear). Only positive weights
// contribute, and all of them must be accounted for by the fitted list.
function consistentStatus(d: LSTMStatus): boolean {
  if (d.status !== "ok" || count(d.samples) === null || count(d.threshold) === null || d.threshold < 1) return false;
  const observed = count(d.observed_samples);
  if (observed === null) {
    // Older servers only expose the dense series length.
    if (d.observed_samples !== undefined || d.eligible_for_training !== undefined ||
        d.observations_remaining !== undefined || d.lstm_in_ensemble != null) return false;
  } else if (observed > d.samples || d.eligible_for_training !== (observed >= d.threshold) ||
      d.observations_remaining !== Math.max(0, d.threshold - observed)) return false;

  const names = d.models_active ?? [];
  if (!Array.isArray(names) || !names.every(name => typeof name === "string")) return false;
  const fitted = new Set(names.map(name => name.toLowerCase().replace(/^lineartrend$/, "linear")));
  const models = ["lstm", "prophet", "linear"];
  if (fitted.size !== names.length || [...fitted].some(name => !models.includes(name))) return false;
  const weights = d.weights ?? {};
  if (typeof weights !== "object" || Array.isArray(weights)) return false;
  const entries = Object.entries(weights);
  if (entries.length) {
    if (entries.some(([name, weight]) => !models.includes(name) || !Number.isFinite(weight)
      || weight < 0 || weight > 1 || (weight > 0 && !fitted.has(name)))) return false;
    if (Math.abs(entries.reduce((sum, [, w]) => sum + w, 0) - 1) > 1e-8) return false;
  }

  const member = d.lstm_in_ensemble;
  if (d.reason_code != null || observed === 0) {
    const expected = observed === 0 ? "no_observations" : "ensemble_fit_failed";
    return d.reason_code === expected && member == null && !fitted.size && !entries.length;
  }
  if (member == null) return true;
  if (typeof member !== "boolean" || member !== fitted.has("lstm")) return false;
  return !member || (d.eligible_for_training === true && (!entries.length || weights.lstm > 0));
}

export function LSTMProgressWidget() {
  const { data, isLoading, isError } = useQuery({
    queryKey: ["lstm-status"],
    queryFn: () => api<LSTMStatus>("/lstm-status"),
    refetchInterval: 30000,
  });
  if (isLoading) return (
    <div className="lstm-progress-widget loading">
      <div className="spinner" /><span>Loading LSTM status...</span>
    </div>
  );
  // Query retains old data after failed refetch: the error takes precedence.
  if (isError || !data || !consistentStatus(data)) return (
    <div className="lstm-progress-widget pending">
      <div className="widget-header"><h3>Forecast data · LSTM</h3>
        <span className="badge pending">Unavailable</span></div>
      <p>Status could not be determined.</p>
    </div>
  );

  const observed = count(data.observed_samples);
  const remaining = count(data.observations_remaining);
  const membership = data.weights && Object.keys(data.weights).length ? data.lstm_in_ensemble : null;
  const active = membership === true;
  const progress = observed === null ? null : Math.min(observed / data.threshold * 100, 100);
  const label = active ? "✓ Active" : membership === false ? "Not in ensemble" : "Unknown";

  return (
    <div className={`lstm-progress-widget ${active ? "ready" : "pending"}`}>
      <div className="widget-header"><h3>Forecast data · LSTM</h3>
        <span className={`badge ${active ? "ready" : "pending"}`}>{label}</span></div>
      <p>Recorded points in the forecast series. The drift monitor above counts incoming feature observations separately.</p>
      {progress === null ? <p>Observation count unknown; {data.samples} series rows.</p> : (
        <div className="progress-bar-container" role="progressbar" aria-label="Recorded points for training" aria-valuenow={progress} aria-valuetext={`${observed} observed points, training threshold ${data.threshold}`}>
          <div className="progress-bar-fill" style={{ width: `${progress}%`, backgroundColor: active ? "var(--planet)" : "var(--sun)" }} />
          <span className="progress-label">{observed} / {data.threshold} observations ({progress.toFixed(1)}%)</span>
        </div>
      )}
      {data.eligible_for_training === false && remaining !== null && remaining > 0 && (
        <p>{remaining} more observations needed for training eligibility; no activation date is predicted.</p>
      )}
      {data.reason_code === "ensemble_fit_failed" && <p>Ensemble fit failed; LSTM membership is unknown.</p>}
      {data.reason_code === "no_observations" && <p>No observations yet. Training has not started.</p>}
      {active && <p>LSTM is active in ensemble for this fitted series.</p>}
      <div style={{ fontSize: 13 }}>
        <strong>Fitted models:</strong> {Array.isArray(data.models_active) && data.models_active.length ? data.models_active.map(name => /^lstm$/i.test(name) ? "LSTM" : name).join(", ") : "unknown"}<br />
        <strong>Weights:</strong> LSTM {share(data.weights?.lstm)}, Prophet {share(data.weights?.prophet)}, Linear {share(data.weights?.linear)}
      </div>
      <div className="widget-footer"><span className="info-text">
        Training eligibility requires {data.threshold} observed points; it does not guarantee a successful fit or forecast accuracy.
      </span></div>
    </div>
  );
}
