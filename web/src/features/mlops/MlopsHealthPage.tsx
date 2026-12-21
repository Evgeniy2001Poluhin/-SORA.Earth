import { RetrainLogPanel } from "./RetrainLogPanel";
import { SchedulerPanel } from "./SchedulerPanel";
import { FeatureImportancePanel } from "./FeatureImportancePanel";
import { useQuery } from "@tanstack/react-query";
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer } from "recharts";
import { mlopsApi } from "@/api/endpoints/mlops";
import { TRAINING_METRICS_NOTE } from "../evaluate/successProbabilityNote";
import "./mlops.css";

export function MlopsHealthPage() {
  const h  = useQuery({ queryKey: ["mlops-health"], retry: false, queryFn: mlopsApi.health, refetchInterval: 10000 });
  const st = useQuery({ queryKey: ["model-status"], queryFn: mlopsApi.modelStatus });
  const m  = useQuery({ queryKey: ["model-metrics"], queryFn: mlopsApi.modelMetrics });

  if (h.isLoading || st.isLoading || m.isLoading)
    return <div className="card-body"><p style={{ color: "var(--muted)" }}>Loading MLOps status...</p></div>;
  if (h.isError || st.isError || m.isError)
    return <section className="shell-access" role="alert">
      <div className="eyebrow">Model monitoring</div>
      <h1 className="display">Failed to load MLOps status</h1>
      <p>Missing information from {[h.isError && "service health", st.isError && "model status", m.isError && "model metrics"].filter(Boolean).join(", ")}. The health of the models is unknown.</p>
      <button className="theme-toggle" disabled={[h, st, m].some(q => q.isFetching)}
        onClick={() => [h, st, m].forEach(q => { if (q.isError) void q.refetch(); })}>Retry</button>
    </section>;

  const health  = h.data!;
  const status  = st.data!;
  const metrics = m.data!;
  const meta    = status?.meta ?? {};

  // A value the backend did not send is not a measurement. Absent and a
  // measured zero are different answers, so only a real number is drawn as one.
  const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const show = (v: number | null, digits?: number): string =>
    v == null ? "—" : digits === undefined ? String(v) : v.toFixed(digits);
  // A real 0 is "0.0s"; only an absent or non-finite duration is a dash.
  const fmtDuration = (v: unknown): string => {
    const n = numOrNull(v);
    return n == null ? "—" : n.toFixed(1) + "s";
  };

  const ds = health?.drift_status;
  // "No baseline" and "insufficient data" are unmeasured, so they are neutral,
  // not the green of a stable reading.
  const driftColor =
    ds === "stable"
      ? "var(--planet)"
      : ds == null || ds === "no_baseline" || ds === "insufficient_data" || ds === "unknown"
        ? "var(--muted, #9aa0a6)"
        : "var(--danger, #EF4444)";
  const ms = health?.model_status;
  const modelColor =
    ms === "healthy" ? "var(--planet)" : ms == null ? "var(--muted, #9aa0a6)" : "var(--danger, #EF4444)";

  const accuracy     = numOrNull(metrics?.metrics?.accuracy);
  const f1           = numOrNull(metrics?.metrics?.f1_score);
  const rocAuc       = numOrNull(metrics?.metrics?.roc_auc);
  const bestF1       = numOrNull(metrics?.metrics?.best_f1);
  const testSamples  = numOrNull(metrics?.metrics?.test_samples);
  const trainSamples = numOrNull(metrics?.metrics?.train_samples);
  const metricBars = [
    { name: "accuracy", value: accuracy },
    { name: "f1",       value: f1 },
    { name: "roc_auc",  value: rocAuc },
    { name: "best_f1",  value: bestF1 },
  ];
  const splitLine =
    testSamples == null
      ? "Test-split size not reported."
      : `Training-time evaluation on a held-out test set of ${testSamples} samples (training set: ${trainSamples ?? "not reported"}).`;

  const models = Array.isArray(metrics?.models_available) ? metrics.models_available : null;
  // A history list the backend did not send is unknown, not an empty history.
  const rh = status?.retrain_history;
  const historyList = Array.isArray(rh) ? rh : null;
  const hist = (historyList ?? []).slice().reverse();

  return (
    <div className="card-body mlops-page">
      <div className="eyebrow" style={{ marginBottom: 8 }}>MLOps · Platform Health</div>
      <h1 className="display" style={{ fontSize: 36, margin: "0 0 8" }}>MLOps Control Room</h1>
      <p style={{ color: "var(--muted)", fontSize: 14, marginBottom: 28 }}>
        Drift detection and training history. Health and drift refresh every 10s; model status and metrics load when the page opens.
      </p>

      <div className="kpi-grid">
        <div className="kpi">
          <div className="kpi-lbl">Model</div>
          <div className="kpi-val" style={{ color: modelColor, fontSize: 18 }}>{(health?.model_status ?? "unknown").toUpperCase()}</div>
        </div>
        <div className="kpi">
          <div className="kpi-lbl">Drift</div>
          <div className="kpi-val" style={{ color: driftColor, fontSize: 18 }}>{(health?.drift_status ?? "unknown").replace("_", " ").toUpperCase()}</div>
        </div>
        <div className="kpi">
          <div className="kpi-lbl">Observations</div>
          <div className="kpi-val tabular">{show(numOrNull(health?.observations_tracked))}</div>
        </div>
        <div className="kpi">
          <div className="kpi-lbl">Threshold</div>
          <div className="kpi-val tabular">{show(numOrNull(status?.current_threshold), 2)}</div>
        </div>
      </div>

      <div className="mlops-section">
        <div className="eyebrow" style={{ marginBottom: 12 }}>Active model</div>
        <div className="kpi-grid">
          <div className="kpi"><div className="kpi-lbl">Algorithm</div><div className="kpi-val mono" style={{ fontSize: 13 }}>{meta?.algorithm ?? "—"}</div></div>
          <div className="kpi"><div className="kpi-lbl">N estimators</div><div className="kpi-val tabular">{meta?.n_estimators ?? "—"}</div></div>
          <div className="kpi"><div className="kpi-lbl">Max depth</div><div className="kpi-val tabular">{meta?.max_depth ?? "—"}</div></div>
          <div className="kpi"><div className="kpi-lbl">Total samples</div><div className="kpi-val tabular">{meta?.total_samples ?? "—"}</div></div>
        </div>
        <p style={{ color: "var(--faint)", fontSize: 11, marginTop: 12, fontFamily: "var(--f-mono)" }}>retrained_at: {meta?.retrained_at ?? "—"}</p>
      </div>

      <div className="mlops-section">
        <div className="eyebrow" style={{ marginBottom: 12 }}>Performance metrics</div>
        <div style={{ height: 220, background: "var(--bg-2)", border: "1px solid var(--line)", borderRadius: 10, padding: 16 }}>
          <ResponsiveContainer width="100%" height={188}>
            <BarChart data={metricBars}>
              <XAxis dataKey="name" stroke="var(--muted)" fontSize={12}/>
              <YAxis domain={[0, 1]} stroke="var(--muted)" fontSize={12}/>
              <Tooltip cursor={{ fill: "var(--bg-3)" }} contentStyle={{ background: "var(--bg)", border: "1px solid rgba(255,255,255,0.1)", fontSize: 12 }}/>
              <Bar dataKey="value" fill="var(--planet)" radius={[4, 4, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
        <p style={{ color: "var(--muted)", fontSize: 12, marginTop: 12 }}>
          {metricBars.map((b) => (
            <span key={b.name} className="tabular" style={{ marginRight: 16 }}>
              {b.name} {b.value == null ? "unavailable" : b.value.toFixed(3)}
            </span>
          ))}
        </p>
        <p style={{ color: "var(--muted)", fontSize: 12, marginTop: 4 }}>{splitLine}</p>
        <p style={{ color: "var(--faint)", fontSize: 12, marginTop: 4 }}>{TRAINING_METRICS_NOTE}</p>
      </div>

      <div className="mlops-section">
        <div className="eyebrow" style={{ marginBottom: 12 }}>Retrain history · {historyList === null ? "—" : hist.length}</div>
        <div className="mlops-table" role="region" aria-label="Retrain history" tabIndex={0}>
          <div className="mlops-row mlops-head">
            <div>Version</div><div>Trigger</div><div className="tabular">Dur</div><div className="tabular">Acc</div><div className="tabular">F1</div><div className="tabular">AUC</div><div>Status</div>
          </div>
          {historyList === null ? (
            <div className="mlops-row"><div style={{ color: "var(--muted)", fontSize: 12 }}>unavailable</div></div>
          ) : hist.map((r) => (
            <div key={r.model_version || r.started_at} className="mlops-row">
              <div className="mono" style={{ fontSize: 11 }}>{r.model_version || "—"}</div>
              <div style={{ color: "var(--muted)", fontSize: 12 }}>{r.trigger_source || "—"}</div>
              <div className="tabular">{fmtDuration(r.duration_sec)}</div>
              <div className="tabular">{r.metrics?.accuracy?.toFixed(3) ?? "—"}</div>
              <div className="tabular">{r.metrics?.f1_score?.toFixed(3) ?? "—"}</div>
              <div className="tabular">{r.metrics?.roc_auc?.toFixed(3) ?? "—"}</div>
              <div><span className="pill" style={{ color: r.status === "success" ? "var(--planet)" : "var(--danger, #EF4444)", background: r.status === "success" ? "rgba(47,224,166,0.12)" : "rgba(239,68,68,0.12)" }}>{r.status}</span></div>
            </div>
          ))}
        </div>
      </div>

      <div className="mlops-section">
        <div className="eyebrow" style={{ marginBottom: 12 }}>Model artifacts · {models === null ? "—" : models.length}</div>
        <div className="mlops-chips">
          {models === null
            ? <span style={{ color: "var(--muted)", fontSize: 12 }}>unavailable</span>
            : models.map((f) => (
                <span key={f} className="mlops-chip">{f}</span>
              ))}
        </div>
      </div>

      <div className="mlops-section">
        <SchedulerPanel/>
      </div>

      <div className="mlops-section mlops-panels">
        <div className="mlops-section"><RetrainLogPanel/></div>
        <div className="mlops-section"><FeatureImportancePanel/></div>
      </div>
    </div>
  );
}