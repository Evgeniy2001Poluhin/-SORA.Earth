import { useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { immediateCalculationOptions, OfflineCalculationError } from "@/app/queryClient";
import { ReadTimeoutError, withReadDeadline } from "@/api/client";
import { probabilityText, effectText } from "./explanationNumbers";
import { ForestWaterfall, OutputArrow } from "./ForestWaterfall";
import { explainApi } from "@/api/endpoints/explain";
import type { ExplainLocalContribution, ExplainLocalRequest } from "@/api/types";
import { PROJECT_NUMBERS } from "@/lib/projectNumbers";
import "./explain.css";
import { isSessionEnded, session } from "@/lib/session";

interface FormValues {
  budget: number;
  co2_reduction: number;
  social_impact: number;
  duration_months: number;
}
// Both endpoints must accept all four values. The waterfall takes the
// ProjectInput ranges, including an explicit zero on the 0–10 social scale.
const inputLimits = {
  budget: PROJECT_NUMBERS.budget_usd,
  co2_reduction: PROJECT_NUMBERS.co2_reduction_tons_per_year,
  social_impact: { ...PROJECT_NUMBERS.social_impact_score, min: 0 },
  duration_months: PROJECT_NUMBERS.project_duration_months,
} as const;

type PresetKey = "WEAK" | "MED" | "BIG";

const PRESETS: Record<PresetKey, FormValues> = {
  WEAK: { budget: 5000,   co2_reduction: 10,   social_impact: 2, duration_months: 3  },
  MED:  { budget: 100000, co2_reduction: 250,  social_impact: 7, duration_months: 24 },
  BIG:  { budget: 500000, co2_reduction: 1000, social_impact: 9, duration_months: 36 },
};
const PRESET_KEYS: PresetKey[] = ["WEAK", "MED", "BIG"];

/** The SHAP value, or null when the server sent none: a missing value is unknown, never 0. */
const shapOf = (c: ExplainLocalContribution): number | null =>
  typeof c.shap_value === "number" && Number.isFinite(c.shap_value) ? c.shap_value : null;

function effectColor(value: number | null) {
  return value == null || value === 0 ? "var(--muted)" : value > 0 ? "var(--planet)" : "var(--coral)";
}

const featureLabels: Record<string, string> = {
  budget: "Budget",
  co2_reduction: "Annual CO₂ reduction",
  social_impact: "Social impact",
  duration_months: "Project duration",
  budget_per_month: "Budget per month",
  co2_per_dollar: "CO₂ reduction per $1,000",
  efficiency_score: "Efficiency score",
  impact_ratio: "Impact ratio",
  budget_efficiency: "Budget efficiency",
  category_enc: "Category input",
  region_enc: "Region input",
  country_gdp_per_capita: "GDP per capita input",
};

// Own the URL for exactly the time this response is on screen.
function WaterfallImage({ blob }: { blob: Blob }) {
  const image = useRef<HTMLImageElement>(null);
  const modal = useRef<HTMLDialogElement>(null);
  const fullImage = useRef<HTMLImageElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (failed || !image.current) return;
    const next = URL.createObjectURL(blob);
    image.current.src = next;
    return () => URL.revokeObjectURL(next);
  }, [blob, failed]);
  if (failed) return <p role="alert">Random forest image unavailable.</p>;
  const enlarge = () => {
    if (!image.current?.src || !fullImage.current || !modal.current) return;
    fullImage.current.src = image.current.src;
    modal.current.showModal();
    const viewport = fullImage.current.parentElement;
    if (viewport) {
      viewport.scrollLeft = 0;
      viewport.scrollTop = 0;
    }
  };
  return <>
    <button type="button" className="explain-preview" onClick={enlarge}
      aria-haspopup="dialog" aria-label="Enlarge random forest chart">
      <img ref={image} alt="SHAP waterfall" aria-describedby="forest-heading"
        onError={() => setFailed(true)} className="explain-img" />
      <span>Enlarge chart</span>
    </button>
    <dialog ref={modal} className="explain-viewer" aria-labelledby="forest-heading">
      <div className="explain-toolbar">
        <strong>Random forest · SHAP</strong>
        <button type="button" onClick={() => modal.current?.close()}>Close</button>
      </div>
      <div className="explain-scroll" tabIndex={0} role="region" aria-label="Full-size chart. Scroll to explore."
        onKeyDown={event => {
          if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
          const view = event.currentTarget;
          if (!["ArrowLeft", "ArrowRight"].includes(event.key) || view.scrollWidth <= view.clientWidth) return;
          event.preventDefault();
          view.scrollLeft += (event.key === "ArrowRight" ? 1 : -1) * Math.round(view.clientWidth / 3);
        }}>
        <img ref={fullImage} alt="Random forest contributions at full size" onError={() => setFailed(true)} />
      </div>
    </dialog>
  </>;
}

type ExplanationRequest = {
  inputs: ExplainLocalRequest;
  controller: AbortController;
  epoch: number;
};

export function ExplainPage() {
  const { register, handleSubmit, reset } = useForm<FormValues>({
    defaultValues: PRESETS.MED,
  });
  // One submission owns both requests. Replacing it must also stop the
  // previous download, even if the same preset was selected again.
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => { pending.current?.abort(); }, []);
  const [submitted, setSubmitted] = useState<ExplanationRequest | null>(null);
  const mut = useMutation({
    ...immediateCalculationOptions,
    mutationFn: async ({ inputs, controller, epoch }: ExplanationRequest) => {
      controller.signal.throwIfAborted();
      session.assertCurrent(epoch);
      const t0 = performance.now();
      const [j, forest] = await withReadDeadline(controller.signal, "Explanation timed out.", signal =>
        Promise.all([explainApi.local(inputs, signal), explainApi.waterfall(inputs, signal)]));
      session.assertCurrent(epoch);
      return { j, forest, ms: performance.now() - t0, epoch };
    },
    onSettled: (_, error, { controller }) => {
      // Promise.all rejects on the first failure. Stop its sibling too.
      if (error) controller.abort();
      if (pending.current === controller) pending.current = null;
    },
  });
  const current = submitted !== null && submitted === mut.variables;
  const result = current && mut.data && session.isCurrent(mut.data.epoch) ? mut.data : null;
  const json = result?.j;
  const elapsed = result?.ms ?? null;
  const change = json ? json.prediction - json.base_value : null;

  const submit = (v: FormValues) => {
    pending.current?.abort();
    const controller = new AbortController();
    const request = { inputs: { ...v }, controller, epoch: session.epoch() };
    pending.current = controller;
    setSubmitted(request);
    mut.mutate(request);
  };
  const applyPreset = (k: PresetKey) => { reset(PRESETS[k]); submit(PRESETS[k]); };
  const discard = () => {
    pending.current?.abort();
    pending.current = null;
    setSubmitted(null);
    mut.reset();
  };

  const contribs = json?.top_contributions ?? [];
  const maxAbs = Math.max(1e-9, ...contribs.map((c) => Math.abs(shapOf(c) ?? 0)));

  return (
    <div className="card-body explain-page">
      <div className="eyebrow" style={{ marginBottom: 8 }}>Explainability / SHAP Lab</div>
      <h1 className="display" style={{ fontSize: 36, margin: "0 0 8px" }}>Why this prediction?</h1>
      <p style={{ color: "var(--muted)", fontSize: 14, marginBottom: 28 }}>
        The waterfall explains the random forest. The summary and top contributions explain Ensemble v2
        with fixed defaults of Solar Energy and Europe. These models can disagree.
        Both estimates are unvalidated for real project outcomes.
      </p>

      <div className="explain-presets">
        {PRESET_KEYS.map((k) => (
          <button key={k} type="button" className="preset-btn" onClick={() => applyPreset(k)}>{k}</button>
        ))}
        {elapsed !== null && (
          <span
            className="elapsed-pill"
            title="Wall-clock time for both requests in this browser. The server does not report whether it answered from a cache."
          >
            {elapsed.toFixed(0)} ms
          </span>
        )}
      </div>

      <form onSubmit={event => void handleSubmit(submit)(event)} onChange={discard} className="explain-form">
        <label><span>Budget USD</span><input type="number" required {...inputLimits.budget} {...register("budget", { valueAsNumber: true })} /></label>
        <label><span>CO2 t/y</span><input type="number" required {...inputLimits.co2_reduction} {...register("co2_reduction", { valueAsNumber: true })} /></label>
        <label><span>Social (0-10)</span><input type="number" required {...inputLimits.social_impact} {...register("social_impact", { valueAsNumber: true })} /></label>
        <label><span>Duration mo.</span><input type="number" required {...inputLimits.duration_months} {...register("duration_months", { valueAsNumber: true })} /></label>
        <button type="submit" className="primary-btn" disabled={mut.isPending}>
          {mut.isPending ? "Computing..." : "Explain"}
        </button>
      </form>

      {current && mut.isError && !isSessionEnded(mut.error) && (
        <p role="alert">{mut.error instanceof OfflineCalculationError ? mut.error.message
          : mut.error instanceof ReadTimeoutError ? "Explanation timed out. Select Explain to try again."
          : "Explanation unavailable. Check your inputs and try again."}</p>
      )}

      <div className="explain-grid">
        <div className="explain-img-wrap">
          <div id="forest-heading" className="eyebrow" style={{ marginBottom: 8 }}>Random forest · SHAP waterfall</div>
          {!result ? <div className="placeholder">Click a preset or fill the form</div>
            : result.forest instanceof Blob ? <WaterfallImage blob={result.forest} />
            : <ForestWaterfall data={result.forest} />}
        </div>
        <div className="explain-ensemble">
          <div className="eyebrow" style={{ marginBottom: 8 }}>Ensemble v2 · Top contributions</div>
          {json && (
            <div className="ensemble-summary">
              <div className="kpi">
                <div className="kpi-lbl">Ensemble v2 baseline</div>
                <div className="kpi-val tabular">{probabilityText(json.base_value, json.prediction)}</div>
              </div>
              <OutputArrow />
              <div className="kpi">
                <div className="kpi-lbl">Ensemble v2 probability (0–1)</div>
                <div className="kpi-val tabular">{probabilityText(json.prediction, json.base_value)}</div>
              </div>
              <div className="kpi">
                <div className="kpi-lbl">Change from baseline</div>
                <div className="kpi-val tabular" style={{ color: effectColor(change) }}>{change === null ? "—" : effectText(change)}</div>
              </div>
            </div>
          )}
          {contribs.length === 0 ? (
            <div className="placeholder small">No data yet</div>
          ) : (
            <div className="contrib-list">
              {contribs.slice(0, 10).map((c) => {
                const shap = shapOf(c);
                const pct = shap === null ? 0 : (Math.abs(shap) / maxAbs) * 100;
                const color = effectColor(shap);
                const text = shap === null ? "—" : effectText(shap);
                return (
                  <div key={c.feature} className="contrib-row">
                    <div className="contrib-name" title={c.feature}>
                      {Object.hasOwn(featureLabels, c.feature) ? featureLabels[c.feature] : c.feature}
                    </div>
                    <div className="contrib-bar-wrap">
                      <div className="contrib-fill" style={{ width: pct + "%", background: color }} />
                    </div>
                    <div className="tabular contrib-val" style={{ color }}>
                      {text}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          {json && <p className="wf-note">The baseline uses simulated values from training statistics.
            Each bar is scaled to the largest contribution shown. A dash means unknown. Zero means no contribution.</p>}
        </div>
      </div>
    </div>
  );
}
