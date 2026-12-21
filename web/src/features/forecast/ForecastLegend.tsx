import { valueLabel } from "./forecastData";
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
