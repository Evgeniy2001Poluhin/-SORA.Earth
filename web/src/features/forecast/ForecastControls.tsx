import { Link } from "react-router-dom";
import { bandLabel } from "./forecastLabels";
import { HORIZONS, METRICS, MODELS, type useForecastSelection } from "./useForecastSelection";

export function ForecastControls({selection, historyOnly}: {
  selection: ReturnType<typeof useForecastSelection>; historyOnly: boolean;
}) {
  const {screen, horizon, metric, model, showBands, update} = selection;
  return (
    <div className="forecast-controls">
      <fieldset disabled={historyOnly}>
        <legend>Horizon</legend>
        <div className="forecast-days">
          {HORIZONS.map(h => (
            <button type="button" key={h} aria-pressed={h === horizon} onClick={() => update({horizon: h})}>
              {h}d
            </button>
          ))}
        </div>
      </fieldset>
      {screen === "single" && <fieldset disabled={historyOnly}>
        <legend>Model</legend>
        <div className="forecast-models">
          {MODELS.map(m => (
            <button type="button" key={m} aria-pressed={m === model} onClick={() => update({model: m})}>
              {m === "lstm" ? "LSTM" : m}
            </button>
          ))}
        </div>
      </fieldset>}
      <fieldset>
        <legend>Metric</legend>
        <div className="forecast-targets">
          {METRICS.map(mt => (
            <button type="button" key={mt.value} aria-pressed={mt.value === metric}
              onClick={() => update({metric: mt.value})}>{mt.label}</button>
          ))}
        </div>
      </fieldset>
      {screen === "single"
        ? <Link to={`/forecast/compare?metric=${metric}&horizon=${horizon}`}>
            Compare Models <span aria-hidden="true">→</span>
          </Link>
        : <label>
            <input type="checkbox" disabled={historyOnly} checked={showBands} onChange={e => update({showBands: e.target.checked})} />
            Show {bandLabel(null)}
          </label>}
    </div>
  );
}
