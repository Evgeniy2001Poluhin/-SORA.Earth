import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { adminApi } from "@/api/endpoints/admin";
import { useAuth } from "@/store/auth";

import { count, validRun } from "./measurements";
import { RunTable } from "./RunTable";

function parseMetrics(raw: string | null) {
  if (typeof raw !== "string") return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function RetrainLogPanel() {
  const user = useAuth((s) => s.user);
  const enabled = user?.role === "admin";
  const q = useQuery({
    queryKey: ["admin-retrain-log", user?.user_id], retry: false,
    gcTime: 0,
    queryFn: () => {
      // Refetching all queries can include inactive entries from a previous user.
      const current = useAuth.getState().user;
      if (current?.role !== "admin" || current.user_id !== user?.user_id) throw new Error("Session changed");
      return adminApi.retrainLog();
    },
    enabled,
    refetchInterval: 30000,
  });

  if (user && !enabled) return null;
  if (!enabled) {
    return (
      <div className="kpi">
        <div className="kpi-lbl">Admin retrain log</div>
        <Link to="/login?next=%2Fmlops" className="mlops-login">Sign in</Link> as an administrator to view the log.
      </div>
    );
  }
  if (q.isLoading) return <div className="card-body"><p style={{ color: "var(--muted)" }}>Loading retrain log...</p></div>;
  const items = q.data?.items;
  const total = count(q.data?.total);
  if (q.isError || !Array.isArray(items) || !items.every(validRun) || total == null || total < items.length ||
      (total > 0 && !items.length)) {
    return <div className="mlops-note" role="alert">
      <strong>Retrain log unavailable</strong>
      <button type="button" className="preset-btn" disabled={q.isFetching} onClick={() => void q.refetch()}>Retry log</button>
    </div>;
  }
  const rows = items.slice(0, 15).map(item => ({ ...item, metrics: parseMetrics(item.metrics_json) }));
  return (
    <div>
      <div className="eyebrow">Administrator log</div>
      <p className="mlops-caption">Showing {rows.length} of {total} log entries</p>
      <RunTable rows={rows} label="Administrator log" />
    </div>
  );
}
