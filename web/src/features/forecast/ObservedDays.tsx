import { type ForecastResponse, valueLabel } from "./forecastData";

type Props = {
  history: ForecastResponse["history"];
  metric: string;
  refreshing: boolean;
  refresh: () => void;
};

/** When the series is short, show its measurements instead of an empty plot. */
export function ObservedDays({ history, metric, refreshing, refresh }: Props) {
  const labelled = history.every(point => point.is_observed != null);
  const observed = history.filter(point => point.is_observed);
  const remaining = 3 - observed.length;
  const title = metric === "score" ? "ESG score" : metric === "prob"
    ? "Model estimate · unvalidated" : "CO₂ reduction";
  return (
    <section className="observed-days" aria-labelledby="observed-title">
      <div>
        <h2 id="observed-title">Shared history</h2>
        <div role="status">
          {labelled ? <>
            <p className="observed-count">{observed.length} of 3 days recorded</p>
            <div className="observed-track" aria-hidden="true">
              {[0, 1, 2].map(i => <span key={i} data-filled={i < observed.length} />)}
            </div>
            <p>At least three observed days are required for a projection. The shared series needs {remaining} more
              {remaining === 1 ? " distinct day" : " distinct days"} of observations.</p>
            <p className="muted">Same-day entries count once. Private projects and interpolated dates do not count.</p>
          </> : <p>At least three observed days are required. The source does not identify which dates were observed.</p>}
        </div>
        <button type="button" className="theme-toggle" onClick={refresh} disabled={refreshing}>
          {refreshing ? "Checking history…" : "Refresh history"}
        </button>
      </div>
      {observed.length > 0 && <div className="observed-values">
        <h3>{title} · daily mean</h3>
        <dl>{observed.map(point => <div key={point.ds}>
          <dt><time dateTime={point.ds}>{point.ds}</time></dt>
          <dd>{valueLabel(point.y, metric)}</dd>
        </div>)}</dl>
        {metric === "prob" && <p className="muted">These are model estimates. Actual project outcomes were not measured here.</p>}
      </div>}
    </section>
  );
}
