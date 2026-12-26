import { RetrainLogPanel } from "./RetrainLogPanel";
import { SchedulerPanel } from "./SchedulerPanel";
import { FeatureImportancePanel } from "./FeatureImportancePanel";
import { useQuery } from "@tanstack/react-query";
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer } from "recharts";
import { mlopsApi } from "@/api/endpoints/mlops";
import { TRAINING_METRICS_NOTE } from "../evaluate/successProbabilityNote";
import { count, fraction, sameSnapshot, textValue, validRun } from "./measurements";
import { RunTable } from "./RunTable";
import "./mlops.css";

export function MlopsHealthPage() {
  const h  = useQuery({ queryKey: ["mlops-health"], retry: false, queryFn: mlopsApi.health, refetchInterval: 10000 });
  const st = useQuery({ queryKey: ["model-status"], retry: false, queryFn: mlopsApi.modelStatus });
  const m  = useQuery({ queryKey: ["model-metrics"], retry: false, queryFn: mlopsApi.modelMetrics });

  if (h.isLoading || st.isLoading || m.isLoading)
    return <div className="card-body"><p style={{ color: "var(--muted)" }}>Loading MLOps status...</p></div>;
  if (h.isError || st.isError || m.isError)
    return <section className="shell-access" role="alert">
      <div className="eyebrow">Model monitoring</div>
      <h1 className="display">Failed to load MLOps status</h1>
      <p>Missing information from {[h.isError && "service health", st.isError && "model status", m.isError && "model metrics"].filter(Boolean).join(", ")}. The health of the models is unknown.</p>
      <button className="theme-toggle" disabled={[h, st, m].some(q => q.isFetching)}
        onClick={() => [h, st, m].forEach(q => { void q.refetch(); })}>Retry</button>
    </section>;

  const health  = h.data;
  const status  = st.data;
  const metrics = m.data;
  const meta    = status?.meta;

  const observations = count(health?.observations_tracked);
  const reportedDrift = health?.drift_status ?? "";
  const ds = ["stable", "drift_detected", "insufficient_data", "no_baseline"].includes(reportedDrift) &&
    (observations || reportedDrift === "insufficient_data" || reportedDrift === "no_baseline") ? reportedDrift : null;
  // "No baseline" and "insufficient data" are unmeasured, so they are neutral,
  // not the green of a stable reading.
  const driftColor =
    ds === "stable"
      ? "var(--planet)"
      : ds == null || ds === "no_baseline" || ds === "insufficient_data" || ds === "unknown"
        ? "var(--muted, #9aa0a6)"
        : "var(--danger, #EF4444)";
  const ms = health && ["healthy", "degraded", "unhealthy", "down"].includes(health.model_status) ? health.model_status : null;
  const modelColor =
    ms === "healthy" ? "var(--planet)" : ms == null ? "var(--muted, #9aa0a6)" : "var(--danger, #EF4444)";

  const matched = sameSnapshot(status, metrics);
  const report = matched ? metrics?.metrics : null;
  const testSamples = count(report?.test_samples);
  const trainSamples = count(report?.train_samples);
  const total = count(meta?.total_samples);
  const badSplit = (report?.test_samples != null && !testSamples) || (report?.train_samples != null && !trainSamples)
    || (testSamples !== null && trainSamples !== null && total !== null && testSamples + trainSamples !== total);
  const metricBars = [
    { name: "accuracy", value: fraction(report?.accuracy) },
    { name: "f1", value: fraction(report?.f1_score) },
    { name: "roc_auc", value: fraction(report?.roc_auc) },
    { name: "best_f1", value: fraction(report?.best_f1) },
  ];
  const splitLine = badSplit ? "Invalid split counts. Sample sizes withheld."
    : testSamples == null ? "Test-split size not reported."
    : `Training-time evaluation on a held-out test set of ${testSamples} samples (training set: ${trainSamples ?? "not reported"}).`;
  const files = metrics?.models_available;
  const models = Array.isArray(files) && files.every(textValue) && new Set(files).size === files.length ? files : null;
  const rh = status?.retrain_history;
  // The endpoint already orders records by descending start time.
  const historyList = Array.isArray(rh) && rh.every(validRun) ? rh : null;

  return (
    <div className="card-body mlops-page">
      <div className="eyebrow" style={{ marginBottom: 8 }}>MLOps · Platform Health</div>
      <h1 className="display" style={{ fontSize: 36, margin: "0 0 8px" }}>MLOps Control Room</h1>
      <p style={{ color: "var(--muted)", fontSize: 14, marginBottom: 28 }}>
        Drift detection and training history. Health and drift refresh every 10s; model status and metrics load when the page opens.
      </p>

      <div className="kpi-grid">
        <div className="kpi">
          <div className="kpi-lbl">Model</div>
          <div className="kpi-val" style={{ color: modelColor, fontSize: 18 }}>{(ms ?? "unknown").toUpperCase()}</div>
        </div>
        <div className="kpi">
          <div className="kpi-lbl">Drift</div>
          <div className="kpi-val" style={{ color: driftColor, fontSize: 18 }}>{(ds ?? "unknown").replaceAll("_", " ").toUpperCase()}</div>
        </div>
        <div className="kpi">
          <div className="kpi-lbl">Observations</div>
          <div className="kpi-val tabular">{observations ?? "—"}</div>
        </div>
        <div className="kpi">
          <div className="kpi-lbl">Threshold</div>
          <div className="kpi-val tabular">{fraction(status?.current_threshold)?.toFixed(2) ?? "—"}</div>
        </div>
      </div>

      <div className="mlops-section">
        <div className="eyebrow" style={{ marginBottom: 12 }}>Active model</div>
        <div className="kpi-grid">
          <div className="kpi"><div className="kpi-lbl">Algorithm</div><div className="kpi-val mono" style={{ fontSize: 13 }}>{textValue(meta?.algorithm) ? meta.algorithm : "—"}</div></div>
          <div className="kpi"><div className="kpi-lbl">N estimators</div><div className="kpi-val tabular">{count(meta?.n_estimators) || "—"}</div></div>
          <div className="kpi"><div className="kpi-lbl">Max depth</div><div className="kpi-val tabular">{count(meta?.max_depth) || "—"}</div></div>
          <div className="kpi"><div className="kpi-lbl">Total samples</div><div className="kpi-val tabular">{total ?? "—"}</div></div>
        </div>
        <p className="mlops-caption">Model version · {textValue(status?.model_version) ? status.model_version : "unknown"}</p>
        {status?.fell_back === true && <p role="status" className="mlops-note">Fallback model in use. These results refer to the loaded seed model.</p>}
      </div>

      <div className="mlops-section">
        <div className="mlops-report-heading">
          <div className="eyebrow">Performance metrics</div>
          <button type="button" className="preset-btn" disabled={st.isFetching || m.isFetching}
            onClick={() => { void st.refetch(); void m.refetch(); }}>Refresh report</button>
        </div>
        {!matched ? (
          <div className="mlops-note" role="alert">
            <strong>Model versions could not be matched</strong>
            <p>Refresh the report to load the model and its training scores together.</p>
          </div>
        ) : <>
        <div style={{ height: 220, background: "var(--bg-2)", border: "1px solid var(--line)", borderRadius: 10, padding: 16 }}>
          <ResponsiveContainer width="100%" height={188}>
            <BarChart data={metricBars}>
              <XAxis dataKey="name" stroke="var(--muted)" fontSize={11} interval={0} tickFormatter={name => ({accuracy:"Acc.",f1:"F1",roc_auc:"AUC",best_f1:"Best F1"}[String(name)] ?? name)}/>
              <YAxis domain={[0, 1]} width={34} stroke="var(--muted)" fontSize={12}/>
              <Tooltip cursor={{ fill: "var(--bg-3)" }} contentStyle={{ background: "var(--bg)", border: "1px solid rgba(255,255,255,0.1)", fontSize: 12 }}/>
              <Bar dataKey="value" isAnimationActive={false} fill="var(--planet)" radius={[4, 4, 0, 0]} />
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
        <p className="mlops-caption">{TRAINING_METRICS_NOTE}</p>
        </>}
      </div>

      <div className="mlops-section">
        <div className="eyebrow" style={{ marginBottom: 12 }}>Retrain history · {historyList?.length ?? "—"}</div>
        <RunTable rows={historyList} label="Retrain history" />
        <p className="mlops-caption">Up to 10 recent log entries, newest first. One training run can produce several entries.</p>
      </div>

      <div className="mlops-section">
        <div className="eyebrow" style={{ marginBottom: 12 }}>Model artifacts · {models === null ? "—" : models.length}</div>
        <p className="mlops-caption">Files in storage. The active model is identified above.</p>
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
        <div className="mlops-section"><FeatureImportancePanel snapshot={status} /></div>
      </div>
    </div>
  );
}