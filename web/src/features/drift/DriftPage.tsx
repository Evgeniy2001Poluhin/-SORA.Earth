import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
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
};

type DriftResponse = {
  status: "stable" | "drift_detected" | "insufficient_data" | "no_baseline";
  timestamp: string;
  observations: number;
  required_min_samples?: number;
  drift_detected: boolean;
  drift_score: number;
  drifted_features: string[];
  features: Record<string, FeatureStat>;
  recent_alerts: Array<{ feature: string; drift_level: string; message: string }>;
};

const LVL_COLOR: Record<string, string> = {
  LOW: "#2FE0A6",
  MEDIUM: "#F5C84B",
  HIGH: "#EF4444",
};

function actionFailure(e: unknown) {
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
  const known = !baseline.isError && typeof baseline.data?.exists === "boolean";
  const fitted = known && baseline.data?.exists === true;

  const fitMut = useMutation({
    mutationFn: async () => {
      const r = await driftBaselineApi.fit();
      if (!r || !["ok", "fitted"].includes(r.status) || !Number.isSafeInteger(r.n_samples) || r.n_samples <= 0) throw new Error();
      return r;
    },
    onSuccess: (r) => { toast.success("Baseline fitted: " + r.n_samples + " samples"); qc.invalidateQueries({ queryKey: ["drift"] }); qc.invalidateQueries({ queryKey: ["drift-baseline"] }); },
    onError: (e: unknown) => toast.error("Fit failed: " + actionFailure(e)),
  });
  const delMut = useMutation({
    mutationFn: async () => {
      const r = await driftBaselineApi.remove();
      if (!r || !["reset", "removed"].includes(r.status)) throw new Error();
    },
    onSuccess: () => { toast.success("Baseline deleted"); qc.setQueryData<DriftBaselineStatus>(["drift-baseline"], (old) => ({ ...(old ?? { exists: false }), exists: false })); qc.invalidateQueries({ queryKey: ["drift"] }); qc.invalidateQueries({ queryKey: ["drift-baseline"] }); },
    onError: (e: unknown) => toast.error("Delete failed: " + actionFailure(e)),
  });
  const simMut = useMutation({
    mutationFn: async (mode: "stable" | "drift") => {
      const r = await driftBaselineApi.simulate(mode, 50);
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
  if (q.isLoading) return <div className="card-body"><p style={{ color: "var(--muted)" }}>Loading drift status...</p></div>;
  if (q.isError) return (
    <section className="drift-page">
      <h1 className="display">Feature Drift</h1>
      <div className="drift-info" role="alert">
        <strong>Failed to load drift status</strong>
        <p>Monitoring is unavailable. No conclusion about a change in inputs can be drawn.</p>
        <button className="preset-btn" disabled={q.isFetching} onClick={() => void q.refetch()}>Retry</button>
      </div>
      <LSTMProgressWidget />
    </section>
  );

  const d = q.data;
  // The worst face of #236, because this is the monitoring page: `{}` is
  // truthy, `d.drift_detected` came back undefined, and the KPI rendered a
  // green STABLE beside a "NaN%" drift score -- a verdict nobody computed,
  // telling an operator the model is fine. Measured, not read.
  //
  // Guarded on the two fields the verdict is built from. Every real branch
  // of `check_drift()` carries both, including "no_baseline" and
  // "insufficient_data" (drift_score 0.0), so no legitimate answer is
  // suppressed by this -- those still render their own status.
  if (!d || !["stable","drift_detected","insufficient_data","no_baseline"].includes(d.status)
      || !Number.isFinite(d.drift_score) || d.drift_score < 0 || d.drift_score > 1
      || (d.status === "stable" && d.drift_detected !== false)
      || (d.status === "drift_detected" && d.drift_detected !== true)) {
    return (
      <div className="card-body">
        <p style={{ color: "var(--muted)" }}>No drift data available yet. Waiting for first observation...</p>
      </div>
    );
  }

  const noData = d.status === "insufficient_data" || d.status === "no_baseline";
  const statusLabel = d.status === "insufficient_data" ? "WAITING FOR DATA" : noData ? "NO BASELINE" : (d.drift_detected ? "DRIFT DETECTED" : "STABLE");
  const statusColor = noData ? "var(--muted)" : (d.drift_detected ? "#EF4444" : "#2FE0A6");
  const features = Object.entries(d.features || {}).filter(([, f]) => f && typeof f === "object"
    && [f.baseline_mean,f.current_mean,f.z_score].every(v => v == null || Number.isFinite(v))
    && (f.drift_level == null || typeof f.drift_level === "string")).sort(
    (a, b) => Math.abs(b[1].z_score ?? 0) - Math.abs(a[1].z_score ?? 0)
  );
  // Absent and zero are different answers (#236). On `insufficient_data` and
  // `no_baseline` the server sends `drift_score: 0.0` as a placeholder and no
  // `features` or `drifted_features` at all -- nothing was measured, and the
  // status line already says so. Every number below is shown only when it was.
  const measuredFeatures = !noData && d.features && features.length === Object.keys(d.features).length ? features.length : null;
  const driftedCount = !noData && Array.isArray(d.drifted_features) ? d.drifted_features.length : null;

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
          <div className="kpi-val tabular">{Number.isInteger(d.observations) && d.observations >= 0 ? d.observations : "—"}</div>
        </div>
        <div className="kpi">
          <div className="kpi-lbl">Drifted features</div>
          <div className="kpi-val tabular" style={{ color: (driftedCount ?? 0) > 0 ? "#EF4444" : "var(--text)" }}>
            {driftedCount ?? "—"}
          </div>
        </div>
      </div>

      {noData && (
        <div className="drift-info" role="status">
          {d.status === "no_baseline" ? (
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
                ? (baseline.data.n_samples + " samples / " + (baseline.data.feature_count ?? "?") + " feats")
                : "not fitted"}
          </div>
        </div>
        {admin ? <>
          <button className="preset-btn" disabled={busy || !known} onClick={() => fitMut.mutate()}>{fitMut.isPending ? "Fitting..." : "Fit baseline"}</button>
          <button className="preset-btn" disabled={busy || !fitted} onClick={() => {
            if (window.confirm("Remove the reference sample? Monitoring will need a new baseline.")) delMut.mutate();
          }}>{delMut.isPending ? "Deleting..." : "Delete baseline"}</button>
          <button className="preset-btn" disabled={busy || !fitted} onClick={() => simMut.mutate("stable")}>Simulate stable</button>
          <button className="preset-btn" disabled={busy || !fitted} onClick={() => simMut.mutate("drift")}>Simulate drift</button>
        </> : <p className="drift-access">
          {role ? "Only administrators can change the baseline or simulate observations." :
            <><a href="/login?next=%2Fdrift">Sign in as an administrator</a> to manage the baseline or run simulations.</>}
        </p>}
        {baseline.isError && <p role="alert">Reference sample status unavailable.</p>}
      </div>

      {!noData && features.length > 0 && <>
      <div className="eyebrow" style={{ marginBottom: 12 }}>Feature breakdown</div>
      <div className="drift-table">
        <div className="drift-row drift-head">
          <div>Feature</div>
          <div className="tabular">Baseline μ</div>
          <div className="tabular">Current μ</div>
          <div className="tabular">|z|</div>
          <div>Severity</div>
        </div>
        {features.map(([name, f]) => (
          <div key={name} className="drift-row">
            <div className="mono" style={{ fontSize: 12 }}>{name}</div>
            <div className="tabular" style={{ color: "var(--muted)" }}>{f.baseline_mean != null ? f.baseline_mean.toFixed(3) : "—"}</div>
            <div className="tabular">{f.current_mean != null ? f.current_mean.toFixed(3) : "—"}</div>
            <div className="tabular" style={{ color: (f.z_score ?? 0) >= 2 ? "#EF4444" : "var(--text)" }}>{f.z_score != null ? f.z_score.toFixed(2) : "—"}</div>
            <div>
              {f.drift_level
                ? <span className="drift-pill" data-level={f.drift_level} style={{ background: LVL_COLOR[f.drift_level] + "22", color: LVL_COLOR[f.drift_level], border: "1px solid " + LVL_COLOR[f.drift_level] + "55" }}>{f.drift_level}</span>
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
                <span className="feature mono">{a.feature}</span>
                <span className="msg">{a.message}</span>
              </div>
            ))}
          </div>
        </>
      )}

      <div className="eyebrow" style={{ marginTop: 32, marginBottom: 12 }}>Temporal trend</div>
      <DriftTimeline/>
      <LSTMProgressWidget />

      <p style={{ color: "var(--faint)", fontSize: 11, marginTop: 32, fontFamily: "var(--f-mono)" }}>
        last update: {d.timestamp ? Number.isFinite(Date.parse(d.timestamp)) ? new Date(d.timestamp).toLocaleTimeString() : "—" : "—"}
      </p>
    </section>
  );
}

