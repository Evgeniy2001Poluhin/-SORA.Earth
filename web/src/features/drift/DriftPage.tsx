import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { immediateCalculationOptions, OfflineCalculationError } from "@/app/queryClient";
import { useAuth } from "@/store/auth";
import { toast } from "sonner";
import { driftBaselineApi } from "@/api/endpoints/driftBaseline";
import type { DriftBaselineStatus } from "@/api/types";
import { DriftTimeline } from "./DriftTimeline";
import { LSTMProgressWidget } from "./LSTMProgressWidget";
import { ApiError, api } from "@/api/client";
import "./drift.css";
import "./lstm-progress.css";
import { errorMessage } from "@/lib/errors";

type FeatureStat = {
  baseline_mean: number;
  baseline_std: number;
  current_mean: number;
  z_score: number;
  drift: boolean;
  drift_level: "LOW" | "MEDIUM" | "HIGH";
  severity: string;
  reason?: string;
};

type DriftResponse = {
  status: "stable" | "drift_detected" | "insufficient_data" | "no_baseline";
  timestamp: string;
  observations: number;
  required_min_samples?: number;
  reason_code?: string;
  drift_detected: boolean;
  drift_score: number;
  drifted_features: string[];
  features: Record<string, FeatureStat>;
  recent_alerts: Array<{ feature: string; drift_level: string; message: string }>;
};

function featureLabel(name: string) {
  return name.replaceAll("_", " ").replace(/co2/g, "CO₂").replace(/^./, c => c.toUpperCase());
}

function validBaseline(b?: DriftBaselineStatus): b is DriftBaselineStatus {
  if (!b || typeof b.exists !== "boolean" || ("fitted" in b && b.fitted !== b.exists)) return false;
  return !b.exists || [b.n_samples, b.feature_count].every(v => typeof v === "number" && Number.isSafeInteger(v) && v > 0);
}

// A 200 response can still have no comparable rows or disagree with itself.
// Reconcile the aggregate against the same feature set as _baseline_drift_check.
function consistentReport(d: DriftResponse): boolean {
  if (!Number.isSafeInteger(d.observations) || d.observations < 0 ||
      !Number.isFinite(d.drift_score) || d.drift_score < 0 || d.drift_score > 1 ||
      (d.recent_alerts !== undefined && !Array.isArray(d.recent_alerts))) return false;
  if (d.reason_code === "no_comparable_features" && (d.status !== "insufficient_data" ||
      d.required_min_samples !== undefined || d.observations === 0)) return false;
  if (d.status === "no_baseline" || d.status === "insufficient_data") {
    return d.drift_detected === false && d.drift_score === 0 && !d.recent_alerts?.length &&
      (d.drifted_features === undefined || (Array.isArray(d.drifted_features) && !d.drifted_features.length)) &&
      (d.features === undefined || (d.features != null && typeof d.features === "object" &&
        !Array.isArray(d.features) && !Object.keys(d.features).length)) &&
      (d.required_min_samples === undefined ||
        (Number.isSafeInteger(d.required_min_samples) && d.required_min_samples > d.observations));
  }

  if (!["stable", "drift_detected"].includes(d.status) || !d.observations ||
      !d.features || typeof d.features !== "object" || Array.isArray(d.features) ||
      !Array.isArray(d.drifted_features)) return false;
  const rows = Object.entries(d.features);
  const flagged = new Set<string>();
  let measured = 0;
  for (const [name, f] of rows) {
    if (!name.trim() || !f || typeof f.drift !== "boolean") return false;
    if (f.reason === "no numeric observations" && !f.drift &&
        [f.baseline_mean, f.baseline_std, f.current_mean, f.z_score, f.drift_level].every(v => v == null)) continue;
    if (![f.baseline_mean, f.baseline_std, f.current_mean, f.z_score].every(Number.isFinite) ||
        f.baseline_std < 0 || f.z_score < 0 ||
        !(f.drift ? ["HIGH", "MEDIUM"].includes(f.drift_level) : f.drift_level === "LOW")) return false;
    measured++;
    if (f.drift) flagged.add(name);
  }
  if (!measured || d.drift_detected !== (flagged.size > 0) || d.drift_detected !== (d.status === "drift_detected") ||
      d.drifted_features.length !== flagged.size || new Set(d.drifted_features).size !== flagged.size ||
      !d.drifted_features.every(name => flagged.has(name))) return false;
  if (d.recent_alerts?.some(a => !a || !flagged.has(a.feature) || typeof a.message !== "string" ||
      a.drift_level !== d.features[a.feature].drift_level)) return false;
  // The backend rounds to two decimals, including explicit unmeasured rows in the denominator.
  return Math.abs(d.drift_score - flagged.size / rows.length) <= 0.005 + Number.EPSILON &&
    Number(d.drift_score.toFixed(2)) === d.drift_score;
}

const SIMULATION_SIZE = 50;

function actionFailure(e: unknown) {
  if (e instanceof OfflineCalculationError) return "You are offline. Nothing was sent. Reconnect and try again.";
  if (e instanceof ApiError && e.status === 401) return "Sign in again to manage drift settings.";
  if (e instanceof ApiError && e.status === 403) return "Administrator access is required.";
  return "Could not confirm the change. Check the baseline status before trying again.";
}

export function DriftPage() {
  const role = useAuth(s => s.user?.role);
  const admin = role === "admin";
  const q = useQuery({
    queryKey: ["drift"],
    queryFn: () => api<DriftResponse>("/mlops/drift"),
    refetchInterval: 5000, retry: false,
  });
  const qc = useQueryClient();
  const baseline = useQuery({ queryKey: ["drift-baseline"], queryFn: driftBaselineApi.status, retry: false, refetchInterval: 30000 });
  const known = !baseline.isError && validBaseline(baseline.data);
  const fitted = known && baseline.data?.exists === true;

  const fitMut = useMutation({
    ...immediateCalculationOptions,
    mutationFn: async () => {
      const r = await driftBaselineApi.fit();
      if (!r || !["ok", "fitted"].includes(r.status)
        || !Number.isSafeInteger(r.n_samples) || r.n_samples < 2
        || !Array.isArray(r.features) || !r.features.length
        || r.features.some(name => typeof name !== "string" || !name.trim() || name.trim() !== name)
        || new Set(r.features).size !== r.features.length) {
        throw new Error("Unconfirmed reference sample");
      }
      return r;
    },
    onSuccess: (r) => { toast.success("Baseline fitted: " + r.n_samples + " samples"); qc.invalidateQueries({ queryKey: ["drift"] }); qc.invalidateQueries({ queryKey: ["drift-baseline"] }); },
    onError: (e: unknown) => {
      if (e instanceof ApiError && e.status === 422 && e.reasonCode === "invalid_baseline_data") {
        toast.error("The reference sample was not changed. Check the training data for missing or invalid numeric values.");
        return;
      }
      toast.error("Fit failed: " + actionFailure(e));
    },
  });
  const delMut = useMutation({
    ...immediateCalculationOptions,
    mutationFn: async () => {
      const r = await driftBaselineApi.remove();
      if (!r || !["reset", "removed"].includes(r.status)) throw new Error();
    },
    onSuccess: () => { toast.success("Baseline deleted"); qc.setQueryData<DriftBaselineStatus>(["drift-baseline"], (old) => ({ ...(old ?? { exists: false }), exists: false })); qc.invalidateQueries({ queryKey: ["drift"] }); qc.invalidateQueries({ queryKey: ["drift-baseline"] }); },
    onError: (e: unknown) => toast.error("Delete failed: " + actionFailure(e)),
  });
  const simMut = useMutation({
    ...immediateCalculationOptions,
    mutationFn: async (mode: "stable" | "drift") => {
      const r = await driftBaselineApi.simulate(mode, SIMULATION_SIZE);
      if (r?.status !== "skipped" && !(r?.status === "simulated" && r.mode === mode && Number.isSafeInteger(r.observations) && r.observations > 0)) throw new Error();
      return r;
    },
    // Reads the answer instead of repeating the request. The endpoint
    // debounces itself for two seconds and replies `skipped`; this used to
    // announce "Simulated <mode>" for that too, so the user was told a
    // simulation had run when the observation window had not been touched.
    onSuccess: (r, mode) => {
      if (r.status === "skipped") {
        toast("Not simulated — another run started less than 2s ago");
      } else {
        toast.success("Simulated " + mode);
      }
      qc.invalidateQueries({ queryKey: ["drift"] });
    },
    // Selected by `reason_code`, not by the wording of the sentence (#250).
    // This used to ask whether the message contained "fit baseline first", so
    // rewording it, adding a full stop or translating it would have replaced
    // the hint with a generic failure and nothing would have gone red.
    //
    // The substring is kept as a *transitional* fallback, and only that: it
    // covers the window in which a freshly loaded bundle talks to a backend
    // that has not been redeployed yet. Once this frontend and the endpoint
    // are deployed together it is dead weight, and both branches are tested
    // so removing it is a one-line change with a test that says whether it
    // still matters.
    onError: (e: unknown) => {
      const msg = errorMessage(e, "");
      const reason = e instanceof ApiError ? e.reasonCode : null;
      if (reason === "baseline_not_fitted" || (reason === null && msg.includes("fit baseline first"))) {
        toast("Fit baseline before simulating");
      } else {
        toast.error("Simulate failed: " + actionFailure(e));
      }
    },
  });

  const busy = fitMut.isPending || delMut.isPending || simMut.isPending;
  function simulate(mode: "stable" | "drift") {
    const scenario = mode === "stable" ? "stable inputs" : "a shift in inputs";
    if (window.confirm(`Simulate ${scenario}? This will replace the current window with ${SIMULATION_SIZE} generated observations for everyone. Only use this in a test environment.`)) {
      simMut.mutate(mode);
    }
  }

  if (q.isLoading) return <div className="card-body"><p style={{ color: "var(--muted)" }}>Loading drift status...</p></div>;
  const d = q.data;
  if (q.isError || !d || !consistentReport(d)) return (
    <section className="drift-page">
      <h1 className="display">Feature Drift</h1>
      <div className="drift-info" role="alert">
        <strong>{q.isError ? "Failed to load drift status" : "Drift report incomplete"}</strong>
        <p>{q.isError ? "Monitoring is unavailable." : "The measurements are missing or inconsistent."} No conclusion about a change in inputs can be drawn.</p>
        <button className="preset-btn" disabled={q.isFetching} onClick={() => void q.refetch()}>Retry</button>
      </div>
      <LSTMProgressWidget />
    </section>
  );

  const noData = d.status === "insufficient_data" || d.status === "no_baseline";
  const incompatible = d.reason_code === "no_comparable_features";
  const statusLabel = incompatible ? "NO COMPARISON" : d.status === "insufficient_data" ? "WAITING FOR DATA" : noData ? "NO BASELINE" : (d.drift_detected ? "DRIFT DETECTED" : "STABLE");
  const statusColor = noData ? "var(--muted)" : (d.drift_detected ? "var(--coral)" : "var(--planet)");
  const features = Object.entries(d.features ?? {}).sort((a, b) => (b[1].z_score ?? -1) - (a[1].z_score ?? -1));
  const measuredFeatures = noData ? null : features.filter(([, f]) => f.z_score != null).length;
  const driftedCount = noData ? null : d.drifted_features.length;

  return (
    <section className="drift-page">
      <div className="eyebrow" style={{ marginBottom: 8 }}>MLOps · Model Monitoring</div>
      <h1 className="display" style={{ fontSize: 36, margin: "0 0 8px" }}>Feature Drift</h1>
      <p style={{ color: "var(--muted)", fontSize: 14, marginBottom: 28 }}>
        Compare recent inputs with the reference sample using a mean-shift check (z-score){measuredFeatures != null ? ` across ${measuredFeatures} model features` : ""}. Auto-refresh every 5s.
      </p>

      <div className="drift-kpis">
        <div className="kpi">
          <div className="kpi-lbl">Status</div>
          <div className="kpi-val" style={{ color: statusColor, fontSize: 18 }}>{statusLabel}</div>
        </div>
        <div className="kpi">
          <div className="kpi-lbl">Drift score</div>
          <div className="kpi-val tabular">{noData ? "—" : `${(d.drift_score * 100).toFixed(0)}%`}</div>
        </div>
        <div className="kpi">
          <div className="kpi-lbl">Observations</div>
          <div className="kpi-val tabular">{d.observations}</div>
        </div>
        <div className="kpi">
          <div className="kpi-lbl">Drifted features</div>
          <div className="kpi-val tabular" style={{ color: (driftedCount ?? 0) > 0 ? "var(--coral)" : "var(--text)" }}>
            {driftedCount ?? "—"}
          </div>
        </div>
      </div>

      {measuredFeatures != null && (
        <p className="drift-summary">
          {driftedCount} of {features.length} features flagged. This check compares inputs. Forecast accuracy needs a separate evaluation.
        </p>
      )}
      {measuredFeatures != null && measuredFeatures < features.length && (
        <p className="drift-info">Partial coverage. Only {measuredFeatures} of {features.length} features have measurements.
          The reported percentage includes all {features.length} rows. A dash marks a missing measurement.</p>
      )}
      {noData && (
        <div className="drift-info" role="status">
          {incompatible ? (
            <><strong>No comparable inputs</strong>
              <p>Check that the incoming fields match the reference sample and contain numeric values.
                The observation count alone cannot show whether inputs changed.</p></>
          ) : d.status === "no_baseline" ? (
            <><strong>No reference sample for comparison</strong>
              <p>A baseline is needed to tell whether project inputs have changed. An administrator can set one.</p></>
          ) : (
            <><strong>Waiting for more observations</strong>
              <p>{Number.isInteger(d.required_min_samples) && (d.required_min_samples ?? 0) > 0
                ? `At least ${d.required_min_samples} observations are needed for this check.`
                : "Too few observations to measure a shift."} A dash means no measurement is available.</p></>
          )}
        </div>
      )}
      <div className="eyebrow" style={{ marginBottom: 12 }}>Reference sample</div>
      <div style={{ display: "flex", gap: 12, marginBottom: 24, alignItems: "center", flexWrap: "wrap" }}>
        <div className="kpi" style={{ minWidth: 220 }}>
          <div className="kpi-lbl">Baseline</div>
          <div className="kpi-val tabular" style={{ fontSize: 14 }}>
            {!known || baseline.data === undefined
              ? "—"
              : baseline.data.exists
                ? `${baseline.data.n_samples} sample${baseline.data.n_samples === 1 ? "" : "s"} / ${baseline.data.feature_count} feature${baseline.data.feature_count === 1 ? "" : "s"}`
                : "not fitted"}
          </div>
        </div>
        {admin ? <>
          <button className="preset-btn" disabled={busy || !known} onClick={() => {
            if (!fitted || window.confirm("Replace the shared reference sample with statistics from the training data?")) fitMut.mutate();
          }}>{fitMut.isPending ? "Fitting..." : "Fit baseline"}</button>
          <button className="preset-btn" disabled={busy || !fitted} onClick={() => {
            if (window.confirm("Remove the shared reference sample and all current observations? Monitoring will need a new baseline.")) delMut.mutate();
          }}>{delMut.isPending ? "Deleting..." : "Delete baseline"}</button>
          <div className="drift-simulation" role="group" aria-labelledby="simulation-title">
            <div>
              <strong id="simulation-title">Test environment only</strong>
              <p id="simulation-impact">Either simulation replaces the current observations with {SIMULATION_SIZE} generated examples for all users.</p>
            </div>
            <button className="preset-btn" aria-describedby="simulation-impact" disabled={busy || !fitted} onClick={() => simulate("stable")}>Simulate stable</button>
            <button className="preset-btn" aria-describedby="simulation-impact" disabled={busy || !fitted} onClick={() => simulate("drift")}>Simulate drift</button>
          </div>
        </> : <p className="drift-access">
          {role ? "Only administrators can change the baseline or simulate observations." :
            <><a href="/login?next=%2Fdrift">Sign in as an administrator</a> to manage the baseline or run simulations.</>}
        </p>}
        {!baseline.isLoading && !known && <p role="alert">Reference sample status unavailable.</p>}
      </div>

      {!noData && features.length > 0 && <>
      <div className="eyebrow" style={{ marginBottom: 12 }}>Feature breakdown</div>
      <div className="drift-table drift-breakdown" role="table" aria-label="Feature breakdown">
        <div className="drift-row drift-head" role="row">
          <div role="columnheader">Feature</div>
          <div role="columnheader">Baseline mean</div>
          <div role="columnheader">Current mean</div>
          <div role="columnheader">|z|</div>
          <div role="columnheader">Severity</div>
        </div>
        {features.map(([name, f]) => (
          <div key={name} className="drift-row" role="row">
            <div className="drift-field" role="rowheader" title={name}>{featureLabel(name)}</div>
            <div role="cell" data-label="Baseline mean" className="tabular" style={{ color: "var(--muted)" }}>{f.baseline_mean != null ? f.baseline_mean.toFixed(3) : "—"}</div>
            <div role="cell" data-label="Current mean" className="tabular">{f.current_mean != null ? f.current_mean.toFixed(3) : "—"}</div>
            <div role="cell" data-label="|z|" className="tabular" style={{ color: f.drift ? "var(--coral)" : "var(--text)" }}>{f.z_score != null ? f.z_score.toFixed(2) : "—"}</div>
            <div role="cell" data-label="Severity">
              {f.drift_level
                ? <span className="drift-pill" data-level={f.drift_level}>{f.drift_level}</span>
                : <span style={{ color: "var(--muted)" }}>—</span>}
            </div>
          </div>
        ))}
      </div>

      </>}
      {d.recent_alerts && d.recent_alerts.length > 0 && (
        <>
          <div className="eyebrow" style={{ marginTop: 32, marginBottom: 12 }}>Active alerts</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {d.recent_alerts.map((a, i) => (
              <div key={i} className="drift-alert">
                <span className="icon">⚠</span>
                <span className="feature" title={a.feature}>{featureLabel(a.feature)}</span>
                <span className="msg">{a.message === "Drift detected for " + a.feature
                  ? "Mean shifted from the reference sample." : a.message}</span>
              </div>
            ))}
          </div>
        </>
      )}

      <div className="eyebrow" style={{ marginTop: 32, marginBottom: 12 }}>Temporal trend</div>
      <DriftTimeline/>
      <LSTMProgressWidget />

      <p style={{ color: "var(--muted)", fontSize: 12, marginTop: 32, fontFamily: "var(--f-mono)" }}>
        last update: {typeof d.timestamp === "string" && Number.isFinite(Date.parse(d.timestamp)) ? new Date(d.timestamp).toLocaleTimeString() : "—"}
      </p>
    </section>
  );
}

