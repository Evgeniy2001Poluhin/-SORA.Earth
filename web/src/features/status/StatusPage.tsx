import { useQuery } from "@tanstack/react-query";
import "./status.css";
import { boundedProbe, readProbe } from "@/api/endpoints/health";
import { useProbeConnection } from "../evaluate/useServiceHealth";

const STATUS_KEY = ["status", "uptime"] as const;

// `ok` is null when the response did not carry a boolean for that component.
type Comp = { component: string; ok: boolean | null };
type Status = { overall: string; components: Comp[] };
type Tone = "passed" | "failed" | "unknown";
type Headline = { text: string; detail?: string; tone: Tone };

// These describe the individual checks in app/api/system.py, not a guarantee
// that the entire application or its upstream providers are available.
const CHECKS: Record<string, { label: string; scope: string }> = {
  api: { label: "API", scope: "Does the API respond?" },
  models: { label: "ML Models", scope: "Is RandomForest loaded? Accuracy is not tested." },
  database: { label: "Database", scope: "Does a simple query succeed?" },
  external_data: { label: "External Data", scope: "Are at least 20 countries listed? Freshness is not checked." },
};
const REFRESH_MS = 30000;

/**
 * Keeps only what the backend actually sent. A component whose `ok` is not a
 * boolean becomes `null` (unknown): a missing field, `0` or `"false"` is not a
 * measurement that the component is down (F054). A body with no components is
 * a failed answer, not an empty status that could read as all clear.
 */
function parseStatus(body: unknown): Status {
  const top = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (!Array.isArray(top.components) || top.components.length === 0) {
    throw new Error("status response has no components");
  }
  return {
    overall: typeof top.overall === "string" ? top.overall : "",
    components: top.components.map((raw): Comp => {
      const c = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      return {
        component: typeof c.component === "string" && c.component ? c.component : "Unnamed component",
        ok: typeof c.ok === "boolean" ? c.ok : null,
      };
    }),
  };
}

async function fetchStatus({ signal }: { signal: AbortSignal }): Promise<Status> {
  return boundedProbe(signal, async probeSignal => {
    const r = await fetch("/api/v1/status/uptime", { cache: "no-store", signal: probeSignal });
    return parseStatus(await readProbe(r));
  });
}

/**
 * What the banner may say. "Operational" needs a well-formed answer that says so
 * and no failed refresh since. A failed refresh never leaves the last green
 * answer on screen (F053), and a component that did not report is never read
 * as clear.
 */
function headlineFor(data: Status | undefined, refreshFailed: boolean): Headline {
  if (!data) {
    return refreshFailed
      ? { text: "Status temporarily unavailable", tone: "unknown" }
      : { text: "Checking…", tone: "unknown" };
  }
  if (refreshFailed) {
    return {
      text: "Current status unknown",
      detail: "The latest refresh failed. Results below are from an earlier response.",
      tone: "unknown",
    };
  }
  if (data.overall === "degraded" || data.components.some((c) => c.ok === false)) {
    return { text: "Some checks failed", tone: "failed" };
  }
  // status_summary covers the core only. A partial response, even one
  // with four rows including duplicates, cannot confirm all four probes.
  const seen = new Set(data.components.map(c => c.component));
  if (data.overall === "operational" && seen.size === data.components.length &&
      Object.keys(CHECKS).every(name => seen.has(name)) &&
      data.components.every(c => c.ok === true && Object.hasOwn(CHECKS, c.component))) {
    return { text: "All four core checks passed", tone: "passed" };
  }
  return {
    text: "Status incomplete",
    detail: "The response did not confirm a complete set of core checks.",
    tone: "unknown",
  };
}

/** Previous results must remain distinguishable without relying on colour. */
function cellFor(ok: boolean | null, stale: boolean): Headline {
  if (ok === null) return { text: "Unknown", tone: "unknown" };
  if (stale) return { text: ok ? "Previously passed" : "Previously failed", tone: "unknown" };
  return ok ? { text: "Passed", tone: "passed" } : { text: "Failed", tone: "failed" };
}

export default function StatusPage() {
  // A status page has to survive the outage it exists to report. The checks catch
  // their own failures, so a database outage arrives as a 200 with `database`
  // down. A 500, or a body that is not a status, is a failed refresh (#236).
  //
  // TanStack keeps the last successful answer through a failed refetch, so `data`
  // alone would keep the green headline after a failure. `isError` is read beside
  // it (F053). `retry: false` because the 30-second refetch is the retry. Polling
  // continues in background tabs, as the old timer did, and `gcTime: 0` means every
  // visit starts from a fresh answer, never from a cached green one.
  const q = useQuery({
    queryKey: STATUS_KEY,
    queryFn: fetchStatus,
    refetchInterval: REFRESH_MS,
    refetchIntervalInBackground: true,
    retry: false,
    gcTime: 0,
  });
  const online = useProbeConnection(STATUS_KEY);
  const offline = !online || q.isPaused;
  const data = offline ? undefined : q.data;
  const refreshFailed = q.isError;
  const receivedAt = data && q.dataUpdatedAt ? new Date(q.dataUpdatedAt) : null;
  const head: Headline = offline
    ? { text: "Current status unknown", tone: "unknown" }
    : headlineFor(data, refreshFailed);

  return (
    <section className="service-status" aria-labelledby="service-status-title">
      <h1 id="service-status-title">Service Status</h1>
      <p className="muted">These checks cover the API, loaded models, database and external data.
        Drift monitoring and the model registry have separate status indicators.</p>
      <div className="probe-summary">
        <div role="status" className={`probe-state is-${head.tone}`}>{head.text}</div>
        {receivedAt && (
          <span className="probe-time">
            {refreshFailed ? "Last response received" : "Response received"}{" "}
            <time dateTime={receivedAt.toISOString()}>{receivedAt.toLocaleString()}</time>
          </span>
        )}
      </div>
      {head.detail && <p className="probe-detail">{head.detail}</p>}
      {offline ? <p className="muted">You are offline. Checks will resume when you reconnect.</p> :
        !data ? <p className="muted">{refreshFailed ? "Could not reach the status service." : "Loading…"}</p> :
          <table aria-label={refreshFailed ? "Previous service checks" : "Latest service checks"}>
            <thead>
              <tr><th scope="col">Component</th><th scope="col">Result</th></tr>
            </thead>
            <tbody>{data.components.map((c, i) => {
              const check = Object.hasOwn(CHECKS, c.component) ? CHECKS[c.component] : null;
              const cell = cellFor(c.ok, refreshFailed);
              return (
                <tr key={`${c.component}-${i}`}>
                  <th scope="row">
                    <span>{check?.label ?? c.component}</span>
                    {check && <small>{check.scope}</small>}
                  </th>
                  <td><span className={`probe-state is-${cell.tone}`}>{cell.text}</span></td>
                </tr>);
            })}</tbody>
          </table>}
      <p className="probe-note">Checks every 30 seconds while online.</p>
    </section>
  );
}
