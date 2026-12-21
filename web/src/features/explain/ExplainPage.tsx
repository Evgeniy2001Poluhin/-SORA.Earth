import { useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { immediateCalculationOptions, OfflineCalculationError } from "@/app/queryClient";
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

// Own the URL for exactly the time this response is on screen.
function WaterfallImage({ blob }: { blob: Blob }) {
  const image = useRef<HTMLImageElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (failed || !image.current) return;
    const next = URL.createObjectURL(blob);
    image.current.src = next;
    return () => URL.revokeObjectURL(next);
  }, [blob, failed]);
  if (failed) return <p role="alert">Random forest image unavailable.</p>;
  return <img ref={image} alt="SHAP waterfall" aria-describedby="forest-heading"
    onError={() => setFailed(true)} className="explain-img" />;
}

export function ExplainPage() {
  const { register, handleSubmit, reset } = useForm<FormValues>({
    defaultValues: PRESETS.MED,
  });
  // Hide results on the edit itself, before the queued query notification.
  // Identity also distinguishes two submissions of the very same preset.
  const [submitted, setSubmitted] = useState<FormValues | null>(null);
  const mut = useMutation({
    ...immediateCalculationOptions,
    mutationFn: async (b: ExplainLocalRequest) => {
      const t0 = performance.now();
      const epoch = session.epoch();
      const [j, blob] = await Promise.all([
        explainApi.local(b),
        explainApi.waterfallBlob(b),
      ]);
      session.assertCurrent(epoch);
      return { j, blob, ms: performance.now() - t0, epoch };
    },
  });
  const current = submitted !== null && submitted === mut.variables;
  const result = current && mut.data && session.isCurrent(mut.data.epoch) ? mut.data : null;
  const json = result?.j;
  const elapsed = result?.ms ?? null;

  const submit = (v: FormValues) => {
    const inputs = { ...v };
    setSubmitted(inputs);
    mut.mutate(inputs);
  };
  const applyPreset = (k: PresetKey) => { reset(PRESETS[k]); submit(PRESETS[k]); };
  const discard = () => { setSubmitted(null); mut.reset(); };

  const contribs = json?.top_contributions ?? [];
  const maxAbs = Math.max(1e-9, ...contribs.map((c) => Math.abs(shapOf(c) ?? 0)));

  return (
    <div className="card-body" style={{ padding: 32 }}>
      <div className="eyebrow" style={{ marginBottom: 8 }}>Explainability / SHAP Lab</div>
      <h1 className="display" style={{ fontSize: 36, margin: "0 0 8px" }}>Why this prediction?</h1>
      <p style={{ color: "var(--muted)", fontSize: 14, marginBottom: 28 }}>
        The waterfall explains the random forest. The numbers and contributions explain Ensemble v2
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

      <form onSubmit={handleSubmit(submit)} onChange={discard} className="explain-form">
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
          : "Explanation unavailable. Check your inputs and try again."}</p>
      )}

      {json && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 170px), 1fr))", gap: 16, marginTop: 28, marginBottom: 24 }}>
          <div className="kpi"><div className="kpi-lbl">Ensemble v2 probability (0–1)</div><div className="kpi-val tabular">{json.prediction != null ? json.prediction.toFixed(3) : "—"}</div></div>
          <div className="kpi"><div className="kpi-lbl">Ensemble v2 baseline</div><div className="kpi-val tabular">{json.base_value != null ? json.base_value.toFixed(3) : "—"}</div></div>
          <div className="kpi"><div className="kpi-lbl">Change from baseline</div><div className="kpi-val tabular" style={{ color: (json.prediction ?? 0) >= (json.base_value ?? 0) ? "#2FE0A6" : "#EF4444" }}>{json.prediction != null && json.base_value != null ? ((json.prediction - json.base_value >= 0 ? "+" : "") + (json.prediction - json.base_value).toFixed(3)) : "—"}</div></div>
        </div>
      )}

      <div className="explain-grid">
        <div className="explain-img-wrap">
          <div id="forest-heading" className="eyebrow" style={{ marginBottom: 8 }}>Random forest · SHAP waterfall</div>
          {result ? <WaterfallImage blob={result.blob} /> : <div className="placeholder">Click a preset or fill the form</div>}
        </div>
        <div>
          <div className="eyebrow" style={{ marginBottom: 8 }}>Ensemble v2 · Top contributions</div>
          {json && <p className="muted">The baseline uses simulated values from training statistics.
            Each bar shows the size of one contribution relative to the largest shown. A dash means unknown.</p>}
          {contribs.length === 0 ? (
            <div className="placeholder small">No data yet</div>
          ) : (
            <div className="contrib-list">
              {contribs.slice(0, 10).map((c) => {
                const shap = shapOf(c);
                const pct = shap === null ? 0 : (Math.abs(shap) / maxAbs) * 100;
                const color = shap === null ? "var(--muted)" : shap >= 0 ? "#2FE0A6" : "#EF4444";
                const text = shap === null ? "—" : (shap > 0 ? "+" : "") + shap.toFixed(3);
                return (
                  <div key={c.feature} className="contrib-row">
                    <div className="mono contrib-name">{c.feature}</div>
                    <div className="contrib-bar-wrap">
                      <div className="contrib-bar" style={{ width: pct + "%", background: color }} />
                    </div>
                    <div className="tabular contrib-val" style={{ color }}>
                      {text}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
