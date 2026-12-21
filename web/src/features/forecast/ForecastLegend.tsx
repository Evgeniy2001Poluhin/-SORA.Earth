import { valueLabel, type ForecastResponse } from "./forecastData";
import { lastObservationLabel } from "./forecastLabels";

type LegendRow = {
  label: string;
  color: string;
  value: number;
  detail?: string;
  band?: string;
};

/** A separate block keeps wrapped text off the axes at phone widths. */
export function ForecastLegend({ metric, lastDay, rows }: {
  metric: string;
  lastDay: string;
  rows: LegendRow[];
}) {
  return (
    <ul className="forecast-legend" aria-label="Chart legend">
      {rows.map(row => (
        <li key={row.label}>
          <div>
            <span className="forecast-key" data-series>
              <span aria-hidden style={{ background: row.color }} />{row.label}
            </span>
            <strong>{valueLabel(row.value, metric)}</strong>
          </div>
          {row.band && <span data-series>{row.band}</span>}
          <span>{row.detail ?? lastObservationLabel(lastDay)}</span>
        </li>
      ))}
    </ul>
  );
}


/** Keep the date, evidence and range together even on a narrow touch screen. */
export function ForecastTooltip({ day, series, showBands = true, cursorY }: {
  cursorY?: number;
  day?: string | number;
  series: { name: string; data: ForecastResponse }[];
  showBands?: boolean;
}) {
  if (typeof day !== "string" || !series.length) return null;
  // On phones, dock opposite the pointer within the 280px plot.
  const dock = cursorY != null && cursorY < 140 ? "bottom" : "top";
  const {history, metric} = series[0].data;
  const past = history.find(p => p.ds === day);
  if (past) {
    const source = past.is_observed == null ? "Source unknown"
      : past.is_observed ? "Observed daily mean" : "Interpolated value";
    return <div className="forecast-tip" data-dock={dock} role="status">
      <time dateTime={day}>{day}</time>
      <div><span>{source}</span><strong>{valueLabel(past.y, metric, 3)}</strong></div>
    </div>;
  }
  const points = series.flatMap(({name, data}) => {
    const point = data.forecast.find(p => p.ds === day);
    return point ? [{name, point}] : [];
  });
  if (points.length !== series.length) return null;
  return <div className="forecast-tip" data-dock={dock} role="status">
    <time dateTime={day}>{day} · Forecast</time>
    {points.map(({name, point}) => <div key={name}>
      <span>{name}</span><strong>{valueLabel(point.yhat, metric, 3)}</strong>
      {showBands && <small>{valueLabel(point.yhat_lower, metric)} – {valueLabel(point.yhat_upper, metric)}</small>}
    </div>)}
    {showBands && <small>Model ranges · coverage unverified</small>}
  </div>;
}
