import { useRef } from "react";
import type { ForestData } from "@/api/endpoints/explain";
import { probabilityText, effectText } from "./explanationNumbers";
import "./forest.css";

const labels: Record<string, string> = {
  budget_per_month: "Monthly budget",
  duration_months: "Duration",
  budget: "Budget",
  co2_per_dollar: "CO₂ per $1,000",
  efficiency_score: "Efficiency",
  social_impact: "Social impact",
  co2_reduction: "CO₂ reduction",
  year: "Year",
  quarter: "Quarter",
};

export function OutputArrow() {
  return (
    <svg width="26" height="14" viewBox="0 0 26 14" fill="none" aria-hidden="true">
      <path d="M1 7h23m-6-6 6 6-6 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function WaterfallSteps({ data, expanded = false }: { data: ForestData; expanded?: boolean }) {
  // Largest contributions first. All rows use one linear axis, including
  // intermediate sums outside [0,1]. Never clip them to the probability scale.
  const rows = [];
  let running = data.base_value;
  const ordered = [...data.features].sort((a, b) => Math.abs(b.shap_value) - Math.abs(a.shap_value));
  for (const feature of ordered) {
    const start = running;
    running += feature.shap_value;
    rows.push({ ...feature, start, end: running });
  }
  const points = [data.base_value, data.probability, ...rows.map(r => r.end)];
  const low = Math.min(...points);
  const span = Math.max(...points) - low;
  const x = (n: number) => span ? 4 + 92 * (n - low) / span : 50;
  return (
    <div className="wf-body">
      <div className="wf-summary">
        <div><span>Baseline</span><strong>{probabilityText(data.base_value, data.probability)}</strong></div>
        <OutputArrow />
        <div><span>Model output</span><strong>{probabilityText(data.probability, data.base_value)}</strong></div>
      </div>
      <div className="wf-legend">
        <span>Contribution</span><span className="wf-up">Raises</span><span className="wf-down">Lowers</span>
      </div>
      <ol className="wf-steps" aria-label="Random forest contributions, from baseline to model output">
        {rows.map(({ name, value, shap_value: effect, start, end }) => {
          const direction = effect === 0 ? "wf-flat" : effect > 0 ? "wf-up" : "wf-down";
          return <li key={name} className={direction}>
            <span className="wf-name" title={name}>
              {labels[name]}
              {expanded && <small>{name} · {Number(value.toPrecision(5))}</small>}
            </span>
            <span aria-hidden="true" className="wf-plot">
              <span className="wf-segment" style={{
                left: Math.min(x(start), x(end)) + "%",
                width: Math.abs(x(start) - x(end)) + "%",
              }} />
            </span>
            <data value={effect} title={String(effect)}>{effectText(effect).replace(/^-/, "−")}</data>
          </li>;
        })}
      </ol>
      <p className="wf-note">
        Values are rounded. Each step shifts the model output from its baseline.
        {expanded && " The numbers below the labels are model inputs after preprocessing."}
      </p>
    </div>
  );
}

export function ForestWaterfall({ data }: { data: ForestData }) {
  const modal = useRef<HTMLDialogElement>(null);
  return <>
    <WaterfallSteps data={data} />
    <button className="wf-open" type="button" aria-haspopup="dialog"
      aria-label="Enlarge random forest chart" onClick={() => modal.current?.showModal()}>
      <svg width="15" height="15" viewBox="0 0 16 16" stroke="currentColor" fill="none"
        strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M9 2h5v5M14 2 9 7M7 14H2V9m0 5 5-5" />
      </svg>
      Enlarge chart
    </button>
    <dialog ref={modal} className="explain-viewer wf-viewer" aria-label="Random forest · SHAP waterfall">
      <div className="explain-toolbar">
        <strong>Random forest · SHAP</strong>
        <button type="button" onClick={() => modal.current?.close()}>Close</button>
      </div>
      <div className="wf-scroll" tabIndex={0} role="region" aria-label="Detailed forest contributions">
        <WaterfallSteps data={data} expanded />
      </div>
    </dialog>
  </>;
}
