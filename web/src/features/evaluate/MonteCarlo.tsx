import { useMemo } from "react";
import { isEsgScore } from "@/lib/format";
import { isMock } from "@/api/mock";
import type { MonteCarloResponse } from "@/api/types";

// Older responses reported only n, the number of successful scores.
type SampleFields = "status" | "requested" | "failed" | "reason_code";
type MCData = Omit<MonteCarloResponse, SampleFields> & Partial<Pick<MonteCarloResponse, SampleFields>>;

type Props = {
  data: MCData | undefined;
  loading: boolean;
  expectedRuns?: number;
  /** Only a matching service response establishes that every simulation failed. */
  failure?: "no_scores" | "unconfirmed" | "timeout";
  onRun: (n: number) => void;
};

function isUsableDistribution(data: MCData | undefined, expectedRuns?: number): data is MCData {
  if (!data || !Number.isSafeInteger(data.n) || data.n < 1) return false;

  const { mean, min, max, stdev, p10, p50, p90, histogram, requested, failed } = data;
  if (![mean, min, max, p10, p50, p90].every(isEsgScore) || !Number.isFinite(stdev)) return false;
  if (mean < min || mean > max) return false;
  if (stdev < 0 || min > p10 || p10 > p50 || p50 > p90 || p90 > max) return false;

  const counts = histogram?.counts;
  const edges = histogram?.edges;
  if (!Array.isArray(counts) || !Array.isArray(edges) || counts.length === 0 || edges.length !== counts.length + 1) return false;
  if (!counts.every(count => Number.isSafeInteger(count) && count >= 0)) return false;
  if (!edges.every((edge, index) => Number.isFinite(edge) && (index === 0 || edge > edges[index - 1]))) return false;
  // The API pads very narrow distributions to 20 bins of width 0.01.
  // Edges must cover the observed scores, but may extend beyond them.
  if (edges[0] > min || edges[edges.length - 1] < max) return false;
  if (counts.reduce((sum, count) => sum + count, 0) !== data.n) return false;
  // Match the service's [lo, hi) bins. Only the last upper edge is included.
  const contains = (i: number, score: number) =>
    edges[i] <= score && (score < edges[i + 1] || (i === counts.length - 1 && score === edges[i + 1]));
  const first = counts.findIndex(c => c > 0);
  let last = counts.length - 1;
  while (last > first && counts[last] === 0) last--;
  if (!contains(first, min) || !contains(last, max)) return false;

  if (expectedRuns !== undefined && (requested ?? data.n) !== expectedRuns) return false;
  if (requested === undefined && failed === undefined) {
    return data.status === undefined && data.reason_code == null;
  }
  if (data.status !== undefined && data.status !== "ok") return false;
  if (!Number.isSafeInteger(requested) || typeof failed !== "number" ||
      !Number.isSafeInteger(failed) || failed < 0 || requested !== data.n + failed) return false;
  if (failed === 0) return data.reason_code == null;
  return data.reason_code === "partial_sample" || (data.status === undefined && data.reason_code == null);
}

// The text view and the bars share one interval calculation. Trim API padding
// outside the sample, preserving empty gaps and the inclusive final endpoint.
function visibleBins(data: MCData) {
  const { counts, edges } = data.histogram;
  return counts.flatMap((count, i) => {
    const lo = Math.max(data.min, edges[i]);
    const hi = Math.min(data.max, edges[i + 1]);
    const inclusive = i === counts.length - 1 || data.max < edges[i + 1];
    if (lo > hi || (lo === hi && !inclusive)) return [];
    const overlaps = count > 0 && lo <= data.p90 && (hi > data.p10 || (inclusive && hi === data.p10));
    const interval = lo === hi
      ? `ESG score ${lo.toFixed(2)}`
      : `${lo.toFixed(2)} ≤ ESG score ${inclusive ? "≤" : "<"} ${hi.toFixed(2)}`;
    const label = `${interval} · ${count} ${count === 1 ? "simulation" : "simulations"}`;
    const position = count === 0 ? "Empty interval" : overlaps ? "Overlaps P10–P90" : "Outside P10–P90";
    return [{ i, label, count, position, overlaps }];
  });
}

export default function MonteCarlo(props: Props) {
  const { data: raw, loading, failure, onRun } = props;
  const data = !loading && !failure && isUsableDistribution(raw, props.expectedRuns) ? raw : undefined;
  const runs = props.expectedRuns ? `${props.expectedRuns} simulations` : "simulations";
  const problem = failure === "timeout" ? `Timed out waiting for ${runs}. Run again to retry the last calculation.`
    : failure === "no_scores" ? "Simulation failed — no run produced a score."
    : failure === "unconfirmed" ? "Simulation results could not be confirmed."
    : raw !== undefined && !data ? "No usable simulation distribution was returned."
    : null;
  const bins = useMemo(() => data ? visibleBins(data) : [], [data]);
  const max = bins.reduce((largest, bin) => Math.max(largest, bin.count), 1);

  return (
    <div className="mc">
      {isMock && (
        <p className="muted" role="note">Synthetic demo distribution. These values illustrate the chart without running the project simulation.</p>
      )}
      <div className="mc-controls">
        <span className="eyebrow">SIMULATIONS</span>
        {[100, 500, 1000, 2000].map(n => (
          <button key={n} type="button" className="mc-btn" disabled={loading}
            aria-busy={loading && props.expectedRuns === n} onClick={() => onRun(n)}>
            Run {n}
          </button>
        ))}
      </div>

      {!data ? (
        <div className="mc-empty" role={loading ? "status" : problem ? "alert" : undefined}>
          {loading ? `Running ${runs}…` : problem ?? (isMock
            ? "Choose a sample size to display the demo."
            : "Click \"Run\" to simulate input uncertainty (+/- 15% triangular noise on budget, CO2, social impact and duration).")}
        </div>
      ) : (
        <>
          <div className="mc-stats">
            <div>
              <span className="lbl">N</span>
              <span className="val tabular">
                {/* `n` is the count that produced a score. When some raised,
                    both numbers are shown: averaging 50 of 1000 samples is not
                    the same answer as averaging 50 of 50. */}
                {typeof data.failed === "number" && data.failed > 0
                  ? `${data.n} / ${data.requested}`
                  : data.n}
              </span>
            </div>
            <div><span className="lbl">MEAN</span><span className="val tabular">{data.mean.toFixed(1)}</span></div>
            <div><span className="lbl">STDEV</span><span className="val tabular">{data.stdev.toFixed(2)}</span></div>
            <div className="hi"><span className="lbl">P10</span><span className="val tabular">{data.p10.toFixed(1)}</span></div>
            <div className="hi"><span className="lbl">P50</span><span className="val tabular">{data.p50.toFixed(1)}</span></div>
            <div className="hi"><span className="lbl">P90</span><span className="val tabular">{data.p90.toFixed(1)}</span></div>
          </div>

          <div className="mc-hist" role="group" aria-label="Simulations by ESG score">
            {bins.map(({ i, count, label, position, overlaps }) => (
              <div
                key={i}
                role="img"
                aria-label={label}
                aria-description={position}
                className={"mc-bar" + (overlaps ? " in" : "")}
                style={{ height: (count / max) * 100 + "%" }}
                title={label}
              />
            ))}
          </div>

          <div className="mc-axis">
            {data.min === data.max ? (
              <span>{data.n === 1 ? "One simulation scored" : `All ${data.n} simulations scored`} {data.min.toFixed(2)}</span>
            ) : (
              <><span>Min {data.min.toFixed(2)}</span><span>Max {data.max.toFixed(2)}</span></>
            )}
          </div>

          <div>
            <div className="mc-legend">
              <span><i className="dot in" />Bars overlapping the {isMock ? "P10–P90 demo range" : "P10–P90 input-sensitivity band"}</span>
              <span><i className="dot" />Outside the band</span>
            </div>
            {/* The band is percentiles of the score under perturbed inputs.
                It is not a forecast interval, and it says so on the page. */}
            <div style={{ marginTop: 6, fontSize: 11, color: "var(--muted)" }}>
              {isMock
                ? "The sample uses evenly spaced values within six points of the demo score."
                : "How the score moves when inputs are perturbed, not a forecast interval."}
            </div>
          </div>
          <details className="mc-intervals">
            <summary>Score intervals and simulation counts</summary>
            <ul>
              {bins.map(({ i, label, position }) => (
                <li key={i}><span>{label}</span><span>{position}</span></li>
              ))}
            </ul>
          </details>
        </>
      )}
    </div>
  );
}
