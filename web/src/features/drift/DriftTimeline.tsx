import { useQuery } from "@tanstack/react-query";
import { LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid } from "recharts";
import { driftBaselineApi } from "@/api/endpoints/driftBaseline";
import type { MlflowDriftEvent, KsFeatureStat } from "@/api/endpoints/driftBaseline";

/** Rows the server requires before it will run a KS test (`MIN_WINDOW_ROWS`).
 *  Quoted only to make the "not enough data" line specific; the server decides. */
const MIN_KS_ROWS = 10;

/** A number the server actually sent, or null. `Number(null)` is 0 and
 *  `Number(undefined)` is NaN, so the value is type-checked before it is shown. */
const unitValue = (v: unknown): number | null =>
  typeof v === "number" && v >= 0 && v <= 1 ? v : null;

export function DriftTimeline() {
  const tl = useQuery({ queryKey: ["drift-mlflow-history"], queryFn: driftBaselineApi.mlflowHistory, refetchInterval: 30000 });
  const ks = useQuery({ queryKey: ["drift-ks-report"], queryFn: driftBaselineApi.ksReport, refetchInterval: 30000 });

  // TanStack retains the last success on refetch errors. Fail each feed
  // independently so an old finding cannot survive under an outage label.
  const history = tl.isError ? undefined : tl.data;
  const validHistory = history?.status === "ok" && Array.isArray(history.events)
    && history.count === history.events.length
    && history.events.every(event => event !== null && typeof event === "object" && !Array.isArray(event));
  const events: MlflowDriftEvent[] = validHistory ? history.events : [];

  // "0 events" used to cover two different worlds: MLflow answered and holds
  // nothing, or MLflow could not be reached at all. The second is now a 503 and
  // arrives as a rejection, so the two are told apart here rather than counted
  // together.
  const timelineLabel = (): string => {
    if (tl.isLoading) return "loading…";
    if (tl.isError) return "unavailable — MLflow could not be queried";
    if (!validHistory) return "unavailable — incomplete event history";
    return data.length === 1 ? "1 event" : data.length + " events";
  };
  // The payload-level guard above is the correct shape already. What was
  // missing is the same question one level down: every field here has a
  // fallback except `run_id`, so a single event without one threw on
  // `.slice` and took the whole drift page with it -- the timeline renders
  // inside DriftPage. An absent `start_time` was quieter and worse: it sorts
  // as NaN, which reorders the timeline rather than failing (#236).
  const at = (e: MlflowDriftEvent) =>
    typeof e.start_time === "string" ? new Date(e.start_time).getTime() : NaN;
  const text = (value: unknown) => typeof value === "string" && value.trim() ? value : "-";
  // A metric MLflow did not store is absent, not zero. `Number(undefined) || 0`
  // drew such a run at 0% -- and every run on this timeline is a *detected*
  // drift, so that was a drift event drawn as "no drift". The schema says the
  // metric columns vary with what the tracking server stored, and the writer
  // tags a run before it logs the metrics, with a failure branch in between.
  // `Number(null)` is 0, so null is checked before converting.
  const metric = (v: unknown, count = false): number | null => {
    if (typeof v !== "number" && (typeof v !== "string" || !v.trim())) return null;
    const n = Number(v);
    if (count) return Number.isSafeInteger(n) && n >= 0 ? n : null;
    return unitValue(n);
  };
  const data = events
    .slice()
    .sort((a, b) => (Number.isFinite(at(a)) ? at(a) : 0) - (Number.isFinite(at(b)) ? at(b) : 0))
    .map((e) => ({
      timeShort: Number.isFinite(at(e)) ? new Date(at(e)).toLocaleTimeString() : "-",
      drift_score: metric(e["metrics.drift_score"]),
      drifted_count: metric(e["metrics.drifted_features_count"], true),
      run: typeof e.run_id === "string" ? e.run_id.slice(0, 8) : "-",
      baseline: text(e["tags.baseline_id"]),
      features: text(e["params.drifted_features"]),
    }));

  // #239. The KS table used to be labelled "N features" with N counted from
  // whatever `features` happened to hold, so "there is no prediction log yet"
  // reached the screen as "0 features" -- a measurement nobody took. The server
  // now says which of those it is, and every case is answered here by name
  // rather than by counting.
  const features = !ks.isError && ks.data?.status === "ok" ? ks.data.features : null;
  const validFeatures = features && typeof features === "object" && !Array.isArray(features)
    && Object.values(features).every(f => f !== null && typeof f === "object" && !Array.isArray(f));
  const ksFeatures: Array<[string, KsFeatureStat]> = validFeatures ? Object.entries(features) : [];

  const ksLabel = (): string => {
    if (ks.isLoading) return "loading…";
    // A 503 rejects in the client, so an unavailable service arrives here as an
    // error, not as an answer. It must not read as "no drift".
    if (ks.isError) return "unavailable — the test could not be run";
    switch (ks.data?.status) {
      case "ok":
        if (!validFeatures) return "unavailable — incomplete feature report";
        return `${ksFeatures.length} features`;
      case "no_log":
        return "not enough data — no prediction log yet";
      case "insufficient_data":
        return `not enough data — ${ks.data.observations} of ${MIN_KS_ROWS} rows`;
      default:
        return "no data";
    }
  };

  return (
    <div>
      <div className="eyebrow" style={{ marginBottom: 12 }}>Drift timeline (MLflow): {timelineLabel()}</div>
      {data.length > 0 ? (
      <div className="drift-chart-wrap" style={{ marginBottom: 24 }}>
        <ResponsiveContainer width="100%" height="100%" debounce={50}>
          <LineChart data={data} margin={{ top: 8, right: 16, bottom: 8, left: 0 }}>
            <CartesianGrid stroke="var(--line)" strokeDasharray="3 3" />
            <XAxis dataKey="timeShort" stroke="var(--muted)" fontSize={11} />
            <YAxis domain={[0, 1]} stroke="var(--muted)" fontSize={11} />
            <Tooltip contentStyle={{ background: "var(--bg)", border: "1px solid rgba(255,255,255,0.1)", fontSize: 12 }} />
            <Line type="monotone" dataKey="drift_score" stroke="#2FE0A6" strokeWidth={2} dot={{ r: 4, fill: "#2FE0A6" }} activeDot={{ r: 6 }} />
          </LineChart>
        </ResponsiveContainer>
      </div>
      ) : (
        <div className="drift-chart-wrap drift-empty" style={{ marginBottom: 24, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--muted)" }}>
          {tl.isLoading
            ? "Loading timeline…"
            : tl.isError
              ? "MLflow could not be queried"
              : validHistory ? "No drift events yet" : "History data incomplete"}
        </div>
      )}
      {/* The backend returns no threshold for this chart, so none is drawn. A run
          is written only when a check flagged at least one feature, and its score
          is the share flagged (app/mlflow_tracking.py, _log_drift_event_now). */}
      <p style={{ color: "var(--muted)", fontSize: 13, marginTop: -12, marginBottom: 24 }}>
        Each run is recorded only when at least one feature was flagged. Its drift score is the share of features flagged in that run.
      </p>

      <div className="eyebrow" style={{ marginBottom: 12 }}>Kolmogorov-Smirnov per-feature: {ksLabel()}</div>
      {ksFeatures.length > 0 && <div className="drift-table" style={{ marginBottom: 24 }}>
        <div className="drift-row drift-head" style={{ gridTemplateColumns: "1.4fr 1fr 1fr 1fr" }}>
          <div>Feature</div>
          <div className="tabular">KS statistic</div>
          <div className="tabular">p-value</div>
          <div>Decision</div>
        </div>
        {ksFeatures.map(([name, f]) => {
          // The server's own verdict. Absent, it is unknown: "stable" is a claim
          // the server did not make.
          const stat = unitValue(f.ks_stat);
          const p = unitValue(f.p_value);
          const invalid = (f.ks_stat != null && stat === null) || (f.p_value != null && p === null);
          const decision = !invalid && typeof f.drift === "boolean" ? f.drift : null;
          return (
            <div key={name} className="drift-row" style={{ gridTemplateColumns: "1.4fr 1fr 1fr 1fr" }}>
              <div className="mono" style={{ fontSize: 12 }}>{name}</div>
              <div className="tabular">{stat != null ? stat.toFixed(4) : "unavailable"}</div>
              <div className="tabular" style={{ color: p == null ? undefined : decision === true ? "#EF4444" : "var(--muted)" }}>
                {p != null ? p.toFixed(4) : "unavailable"}
              </div>
              <div>
                <span className="drift-pill" style={decision === null
                  ? { color: "var(--muted)", border: "1px solid var(--line)" }
                  : {
                    background: decision ? "rgba(239,68,68,0.12)" : "rgba(47,224,166,0.12)",
                    color: decision ? "#EF4444" : "#2FE0A6",
                    border: "1px solid " + (decision ? "rgba(239,68,68,0.4)" : "rgba(47,224,166,0.4)")
                  }}>{decision === null ? "unknown" : decision ? "DRIFT" : "stable"}</span>
              </div>
            </div>
          );
        })}
      </div>}

      {data.length > 0 && <><div className="eyebrow" style={{ marginBottom: 12 }}>MLflow drift runs</div>
      <div className="drift-table">
        <div className="drift-row drift-head" style={{ gridTemplateColumns: "80px 1fr 80px 80px 1fr 1.2fr" }}>
          <div>Run</div>
          <div>Time</div>
          <div className="tabular">Score</div>
          <div className="tabular">Drifted</div>
          <div>Baseline</div>
          <div>Features</div>
        </div>
        {data.slice().reverse().map((e) => {
          // Shown as recorded, not coloured against a number this page chose: the
          // server sends no threshold for it.
          const scoreColor = e.drift_score == null ? "var(--muted)" : "var(--text)";
          return (
            <div key={e.run} className="drift-row" style={{ gridTemplateColumns: "80px 1fr 80px 80px 1fr 1.2fr" }}>
              <div className="mono" style={{ fontSize: 11 }}>{e.run}</div>
              <div style={{ color: "var(--muted)", fontSize: 12 }}>{e.timeShort}</div>
              <div className="tabular" style={{ color: scoreColor }}>{e.drift_score != null ? `${(e.drift_score * 100).toFixed(0)}%` : "—"}</div>
              <div className="tabular">{e.drifted_count ?? "—"}</div>
              <div className="mono" style={{ fontSize: 11, color: "var(--muted)" }}>{e.baseline}</div>
              <div style={{ fontSize: 11, color: "var(--muted)" }}>{e.features}</div>
            </div>
          );
        })}
      </div></>}

      <p style={{ color: "var(--muted)", fontSize: 13, marginTop: 16, fontFamily: "var(--f-mono)" }}>
        KS test: H0 = the feature has the same distribution as the training data. The server decides DRIFT or stable at its own significance level; this page does not apply one.
      </p>
    </div>
  );
}