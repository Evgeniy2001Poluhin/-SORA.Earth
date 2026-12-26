import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { schedulerApi, type SchedulerStatus } from "@/api/endpoints/scheduler";
import { useAuth } from "@/store/auth";
import { immediateCalculationOptions, OfflineCalculationError } from "@/app/queryClient";
import { count, duration, validRun } from "./measurements";

/**
 * The status only when the scheduler actually answered; null otherwise.
 *
 * - A failed refetch is not an answer. TanStack Query keeps the last good
 *   `data` after an error, so `data` alone would show an old reading as current.
 * - A payload without a boolean `running` says nothing about running.
 * - The local fallback reports `running: false` and no jobs without having
 *   reached the scheduler container. That false is not a measurement, so it
 *   must not read as IDLE.
 */
function answeredStatus(isError: boolean, data: SchedulerStatus | undefined): SchedulerStatus | null {
  if (isError || !data || typeof data.running !== "boolean") return null;
  if (data.source !== "scheduler_container" && data.source !== "local_scheduler") return null;
  return data;
}

export function SchedulerPanel() {
  const user = useAuth((s) => s.user);
  const enabled = !!user;
  const qc = useQueryClient();
  const [msg, setMsg] = useState<string>("");

  const status = useQuery({ queryKey: ["sched-status"], queryFn: schedulerApi.status, enabled, refetchInterval: 15000 });
  const history = useQuery({ queryKey: ["sched-hist"], queryFn: schedulerApi.history, enabled, refetchInterval: 30000 });

  const admin = user?.role === "admin";
  const operation = useMutation({
    ...immediateCalculationOptions,
    mutationFn: (job: "retrain" | "refresh") => job === "retrain" ? schedulerApi.trigger() : schedulerApi.refreshExternal(),
    onMutate: () => {
      setMsg("");
      immediateCalculationOptions.onMutate();
    },
    onSuccess: (answer, job) => {
      const label = job === "retrain" ? "Retraining" : "ESG refresh";
      const outcome = (answer as {status?: unknown} | null)?.status;
      switch (outcome) {
        case "success": setMsg(label + " completed."); break;
        case "skipped": setMsg(label + " was skipped. Check the scheduler before retrying."); break;
        case "degraded": setMsg(label + " completed with gaps. Check data sources."); break;
        case "error": case "failed": setMsg(label + " failed. Review the run log."); break;
        default: setMsg("No confirmation received. Check the run log before retrying.");
      }
      void qc.invalidateQueries({queryKey:["sched-status"]});
      void qc.invalidateQueries({queryKey:["sched-hist"]});
      void qc.invalidateQueries({queryKey:["admin-retrain-log"]});
      if (job === "retrain") {
        for (const key of ["model-status", "model-metrics", "feature-importance", "mlops-health"]) {
          void qc.invalidateQueries({queryKey:[key]});
        }
      }
    },
    onError: (error) => setMsg(error instanceof OfflineCalculationError
      ? "You are offline. Nothing was sent. Reconnect and confirm again."
      : "Could not confirm the action. Check the run log before retrying."),
  });
  if (!enabled) return (<div className="kpi"><div className="kpi-lbl">Scheduler</div><div className="kpi-val" style={{ fontSize: 13 }}>Sign in required</div></div>);

  // Every value below comes from `live`, so a pending, failed or fallback
  // answer shows as unknown rather than as a healthy or empty success.
  const live = answeredStatus(status.isError, status.data);
  const historyFailed = history.isError || (history.isSuccess && (!Array.isArray(history.data)
    || history.data.some(item => !validRun(item) || typeof item.started_at !== "string"
      || !Number.isFinite(Date.parse(item.started_at)) || count(item.id) === null
      || (item.duration_sec != null && duration(item.duration_sec) === "—"))));
  const items = historyFailed ? [] : (history.data ?? []).slice(0, 10);
  const statusText = live ? (live.running ? "RUNNING" : "IDLE") : status.isPending ? "LOADING" : "UNKNOWN";
  const jobsText = live && Array.isArray(live.jobs) &&
    (!("jobs_count" in live) || live.jobs_count === live.jobs.length) ? String(live.jobs.length) : "—";
  const enabledText = typeof live?.enabled === "boolean" ? (live.enabled ? "YES" : "NO") : "—";
  const runsText = count(live?.retrain_history_count) ?? "—";
  const historyNote = historyFailed
    ? "Run history unavailable"
    : history.isPending
      ? "Loading run history..."
      : items.length === 0
        ? "No history yet"
        : null;

  return (
    <div>
      <div className="eyebrow" style={{ marginBottom: 12 }}>Scheduler runs: {runsText}</div>
      <div className="kpi-grid" style={{ marginBottom: 16 }}>
        <div className="kpi"><div className="kpi-lbl">Status</div><div className="kpi-val" style={{ fontSize: 18, color: live?.running ? "var(--planet)" : "var(--muted)" }}>{statusText}</div></div>
        <div className="kpi"><div className="kpi-lbl">Jobs</div><div className="kpi-val tabular">{jobsText}</div></div>
        <div className="kpi"><div className="kpi-lbl">Enabled</div><div className="kpi-val" style={{ fontSize: 18 }}>{enabledText}</div></div>
        <div className="kpi"><div className="kpi-lbl">History</div><div className="kpi-val tabular">{runsText}</div></div>
      </div>
      {admin && <div style={{display:"flex", gap:12, flexWrap:"wrap", marginBottom:16}}>
        <button type="button" className="theme-toggle" disabled={operation.isPending} onClick={() => {
          if (window.confirm("Start a model retraining run now?")) operation.mutate("retrain");
        }}>Trigger retrain</button>
        <button type="button" className="theme-toggle" disabled={operation.isPending} onClick={() => {
          if (window.confirm("Request an update from external ESG sources?")) operation.mutate("refresh");
        }}>Refresh ESG</button>
      </div>}
      {admin && (operation.isPending || msg) && <p role="status" style={{marginBottom:16}}>
        {operation.isPending ? "Waiting for the scheduler…" : msg}
      </p>}
      <div className="mlops-table mlops-scheduler" role="region" aria-label="Scheduler history" tabIndex={0}>
        <div className="mlops-row mlops-head"><div>Started</div><div>Job</div><div>Trigger</div><div className="tabular">Dur</div><div>Version</div><div>Status</div></div>
        {historyNote && (<div className="mlops-row mlops-message"><div style={{ color: historyFailed ? "var(--danger, #EF4444)" : "var(--muted)" }}>{historyNote}</div></div>)}
        {!history.isError && items.map((r) => (
          <div key={r.id} className="mlops-row">
            <div data-label="Started" style={{ fontSize: 11, color: "var(--muted)" }}>{new Date(r.started_at).toLocaleString()}</div>
            <div data-label="Job" className="mono">{r.job_name || "—"}</div>
            <div data-label="Trigger">{r.trigger_source || "—"}</div>
            <div className="tabular" data-label="Time">{duration(r.duration_sec)}</div>
            <div data-label="Version" className="mono">{r.model_version || "—"}</div>
            <div data-label="Status"><span className="pill" data-state={r.status}>{r.status}</span></div>
          </div>
        ))}
      </div>
    </div>
  );
}
