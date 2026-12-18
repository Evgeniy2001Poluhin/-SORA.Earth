import { useMemo } from "react";
import { isEsgScore } from "@/lib/format";

type MCData = {
  /** Simulations that produced a score -- the meaning it always had. */
  n: number;
  /** Simulations asked for, after the endpoint's own clamping. Optional so a
   *  caller still on the pre-contract shape type-checks. */
  requested?: number;
  /** Simulations that raised. `requested === n + failed`. */
  failed?: number;
  mean: number;
  stdev: number;
  min: number;
  max: number;
  p10: number;
  p50: number;
  p90: number;
  histogram: { edges: number[]; counts: number[] };
};

type Props = {
  data: MCData | undefined;
  loading: boolean;
  /** The run failed outright -- every simulation raised, so the server
   *  answered 503. Distinct from "not run yet", which is what an absent
   *  `data` used to mean for both. */
  failed?: boolean;
  onRun: (n: number) => void;
};

function isUsableDistribution(data: MCData | undefined): data is MCData {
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

  if (requested === undefined && failed === undefined) return true;
  return Number.isSafeInteger(requested) && typeof failed === "number" &&
    Number.isSafeInteger(failed) && failed >= 0 && requested === data.n + failed;
}

export default function MonteCarlo(props: Props) {
  const { data: raw, loading, failed, onRun } = props;
  const data = isUsableDistribution(raw) ? raw : undefined;
  const problem = failed ? "Simulation failed — no run produced a score."
    : raw !== undefined && !data ? "No usable simulation distribution was returned."
    : null;
  const max = useMemo(() => {
    if (!data) return 1;
    let m = 1;
    for (const c of data.histogram.counts) if (c > m) m = c;
    return m;
  }, [data]);

  return (
    <div className="mc">
      <div className="mc-controls">
        <span className="eyebrow">SIMULATIONS</span>
        {[100, 500, 1000, 2000].map(n => (
          <button key={n} className="mc-btn" disabled={loading} onClick={() => onRun(n)}>
            {loading ? "..." : "Run " + n}
          </button>
        ))}
      </div>

      {!data ? (
        <div className="mc-empty" role={!loading && problem ? "alert" : undefined}>
          {loading ? "Running simulations..." : problem ??
            "Click \"Run\" to simulate input uncertainty (+/- 15% triangular noise on budget, CO2, social impact and duration)."}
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

          <div className="mc-hist">
            {data.histogram.counts.map((c, i) => {
              const h = (c / max) * 100;
              const center = (data.histogram.edges[i] + data.histogram.edges[i+1]) / 2;
              const inP10P90 = center >= data.p10 && center <= data.p90;
              return (
                <div
                  key={i}
                  className={"mc-bar" + (inP10P90 ? " in" : "")}
                  style={{ height: h + "%" }}
                  title={"score " + center.toFixed(1) + "  count " + c}
                />
              );
            })}
          </div>

          <div className="mc-axis">
            <span>{data.min.toFixed(0)}</span>
            <span>{data.p50.toFixed(0)}</span>
            <span>{data.max.toFixed(0)}</span>
          </div>

          <div>
            <div className="mc-legend">
              <span className="dot in"></span> P10–P90 input-sensitivity band
              <span className="sep">  </span>
              <span className="dot"></span> tails
            </div>
            {/* The band is percentiles of the score under perturbed inputs.
                It is not a forecast interval, and it says so on the page. */}
            <div style={{ marginTop: 6, fontSize: 11, color: "var(--muted)" }}>
              How the score moves when inputs are perturbed, not a forecast interval.
            </div>
          </div>
        </>
      )}
    </div>
  );
}
