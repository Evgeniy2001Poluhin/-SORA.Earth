import { duration, fraction } from "./measurements";

type Run = {
  status: string;
  model_version: string | null;
  trigger_source: string | null;
  duration_sec?: number | null;
  metrics?: { accuracy?: number; f1_score?: number; roc_auc?: number } | null;
};

export function RunTable({ rows, label }: { rows: Run[] | null; label: string }) {
  if (rows === null) return <p className="muted" role="status">unavailable</p>;
  if (!rows.length) return <p className="muted">No training records yet.</p>;
  return (
    <div className="mlops-table" role="region" aria-label={label} tabIndex={0}>
      <div className="mlops-row mlops-head">
        <div>Version</div><div>Trigger</div><div>Time</div><div>Accuracy</div><div>F1</div><div>AUC</div><div>Status</div>
      </div>
      {rows.map((r, index) => (
        <div key={index} className="mlops-row">
          <div className="mono" data-label="Version">{r.model_version || "—"}</div>
          <div data-label="Trigger">{r.trigger_source || "—"}</div>
          <div className="tabular" data-label="Time">{duration(r.duration_sec)}</div>
          <div className="tabular" data-label="Accuracy">{fraction(r.metrics?.accuracy)?.toFixed(3) ?? "—"}</div>
          <div className="tabular" data-label="F1">{fraction(r.metrics?.f1_score)?.toFixed(3) ?? "—"}</div>
          <div className="tabular" data-label="AUC">{fraction(r.metrics?.roc_auc)?.toFixed(3) ?? "—"}</div>
          <div data-label="Status"><span className="pill" data-state={r.status}>{r.status}</span></div>
        </div>
      ))}
    </div>
  );
}
