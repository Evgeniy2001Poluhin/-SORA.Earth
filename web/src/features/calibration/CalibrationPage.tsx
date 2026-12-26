import { useMutation } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { immediateCalculationOptions, OfflineCalculationError } from "@/app/queryClient";
import { calibrationApi } from "@/api/endpoints/calibration";
import type { DiscrepancyResponse } from "@/api/types";
import "./calibration.css";
import { BrierReliabilityPanel } from "./BrierReliabilityPanel";
import { SUCCESS_PROBABILITY_NOTE } from "../evaluate/successProbabilityNote";
import { PROJECT_NUMBERS } from "@/lib/projectNumbers";

interface FormValues {
  budget: number;
  co2_reduction: number;
  social_impact: number;
  duration_months: number;
}

// Keep the comparison endpoint's historical defaults visible and explicit.
const COMPARISON_CONTEXT = { category: "Solar Energy", region: "Europe" } as const;

type PresetKey = "WEAK" | "MED" | "BIG";
const PRESETS: Record<PresetKey, FormValues> = {
  WEAK: { budget: 5000,   co2_reduction: 10,   social_impact: 2, duration_months: 3  },
  MED:  { budget: 100000, co2_reduction: 250,  social_impact: 7, duration_months: 24 },
  BIG:  { budget: 500000, co2_reduction: 1000, social_impact: 9, duration_months: 36 },
};
const PRESET_KEYS: PresetKey[] = ["WEAK", "MED", "BIG"];

const LEVELS = {
  consensus: "LOW SPREAD",
  moderate_disagreement: "MODERATE DISAGREEMENT",
  high_disagreement: "HIGH DISAGREEMENT",
};
const MODELS = [
  { modelId: "rf_v1", label: "Random forest", color: "var(--ocean)" },
  { modelId: "stacking_v2", label: "Base model", color: "var(--calib-purple)" },
  { modelId: "calibrated_v2", label: "Calibrated model", color: "var(--planet)" },
] as const;

function spreadOf(values: number[]) {
  // Retain the six-decimal inputs at the 0.07 and 0.15 decision boundaries.
  return Math.round((Math.max(...values) - Math.min(...values)) * 1e6) / 1e6;
}

// Four percentage decimals preserve all six probability decimals sent by the API.
function modelLabel(proba: number) {
  const full = (proba * 100).toFixed(4);
  return (full.endsWith("00") ? full.slice(0, -2) : full) + "%";
}

function weightedLabel(data: DiscrepancyResponse) {
  const p = data.consensus.weighted_proba;
  const rows = MODELS.map(({ modelId }) => data.models[modelId]).filter(row => row.weight > 0);
  // A rounded server summary can be 0 or 1 despite a nonzero contribution
  // from another estimate. Show a bound without inventing extra digits.
  if (p === 0 && rows.some(row => row.proba > 0)) return "<0.01%";
  if (p === 1 && rows.some(row => row.proba < 1)) return ">99.99%";
  const short = (p * 100).toFixed(1);
  if (p > 0 && p < 1 && (short === "0.0" || short === "100.0")) return modelLabel(p);
  // Compare integer millionths so an exact display like 29% stays exact.
  const displayed = Math.round(Number(short) * 1e4);
  const values = rows.map(row => Math.round(row.proba * 1e6));
  const outside = displayed < Math.min(...values) || displayed > Math.max(...values);
  return (outside ? "≈" : "") + short + "%";
}

function deviationLabel(data: DiscrepancyResponse) {
  const std = data.divergence.std;
  if (std === 0 && MODELS.some(({ modelId }) => data.models[modelId].proba !== data.models.rf_v1.proba)) {
    return "<0.01 pp";
  }
  return (std * 100).toFixed(2) + " pp";
}

function gapLabel(data: DiscrepancyResponse) {
  const values = MODELS.map(({ modelId }) => data.models[modelId].proba);
  const points = spreadOf(values) * 100;
  const rounded = Number(points.toFixed(2));
  // Do not round a small gap to zero or back onto a classification threshold.
  const gap = [0, 7, 15].includes(rounded) ? Number(points.toFixed(4)) : rounded;
  if (!gap) return "All three estimates are equal.";
  const lowest = MODELS[values.indexOf(Math.min(...values))].label;
  const highest = MODELS[values.indexOf(Math.max(...values))].label;
  return lowest + " and " + highest.toLowerCase() + " differ by " + gap +
    (gap === 1 ? " percentage point." : " percentage points.");
}

const fraction = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;

function usableComparison(r: DiscrepancyResponse) {
  if (!r || typeof r.recommendation !== "string" || !Object.prototype.hasOwnProperty.call(LEVELS, r.recommendation)
    || !fraction(r.consensus?.weighted_proba)
    || !fraction(r.divergence?.max_spread) || !fraction(r.divergence.std)) return false;
  const copies = r.copied_from;
  if (copies !== undefined && (!copies || typeof copies !== "object"
    || Array.isArray(copies) || Object.keys(copies).length !== 0)) return false;
  const rows = [r.models?.rf_v1, r.models?.stacking_v2, r.models?.calibrated_v2];
  if (!rows.every(row => fraction(row?.proba) && fraction(row?.weight))) return false;
  if (!["weighted_avg", "weighted_average"].includes(r.consensus.method)) return false;
  const totalWeight = rows.reduce((sum, row) => sum + row.weight, 0);
  if (Math.abs(totalWeight - 1) > 1e-9) return false;

  // Match the server: a weighted estimate and an unweighted population spread.
  const values = rows.map(row => row.proba);
  const weighted = rows.reduce((sum, row) => sum + row.weight * row.proba, 0) / totalWeight;
  const mean = values.reduce((sum, p) => sum + p, 0) / values.length;
  const std = Math.sqrt(values.reduce((sum, p) => sum + (p - mean) ** 2, 0) / values.length);
  const spread = spreadOf(values);
  const level = spread > 0.15 ? "high_disagreement" : spread > 0.07 ? "moderate_disagreement" : "consensus";

  // Model rows have six decimals, but summary fields are rounded to four.
  const matches = (computed: number, reported: number) => Math.abs(computed - reported) <= 0.00005 + 1e-9;
  return level === r.recommendation && matches(weighted, r.consensus.weighted_proba)
    && matches(std, r.divergence.std) && matches(spread, r.divergence.max_spread);
}

function treeSummary(tree: DiscrepancyResponse["tree_uncertainty"]) {
  const range = tree?.ci_90;
  if (!Array.isArray(range) || range.length !== 2 || !fraction(range[0]) || !fraction(range[1])
    || range[0] > range[1] || !fraction(tree.std) || tree.std > 0.5 || !Number.isSafeInteger(tree.n_trees)
    || (tree.n_trees ?? 0) <= 0) return null;
  return { low: range[0], high: range[1], std: tree.std, count: tree.n_trees };
}

export function CalibrationPage() {
  const { register, handleSubmit, reset } = useForm<FormValues>({
    defaultValues: PRESETS.MED,
  });
  const mut = useMutation({
    ...immediateCalculationOptions,
    mutationFn: (b: FormValues) => calibrationApi.discrepancy({ ...b, ...COMPARISON_CONTEXT }),
  });
  const response = mut.data;
  const data = response && usableComparison(response) ? response : null;
  const tree = data && treeSummary(data.tree_uncertainty);

  const submit = (v: FormValues) => mut.mutate(v);
  const applyPreset = (k: PresetKey) => { reset(PRESETS[k]); mut.mutate(PRESETS[k]); };

  const level = data?.copied_from && data.recommendation !== "comparison_unavailable"
    ? data.recommendation : null;

  return (
    <div className="card-body calibration-page">
      <div className="eyebrow">Calibration</div>
      <h1 className="display">Model comparison</h1>
      <p className="calib-intro">
        Compare estimates for the same project. A small spread does not establish forecast accuracy.
      </p>

      <p className="calib-context" id="comparison-context">
        <strong>{COMPARISON_CONTEXT.category} · {COMPARISON_CONTEXT.region}</strong>
        <span>Fixed inputs for the base and calibrated models. Saved projects are not loaded here.</span>
      </p>
      <div className="calib-presets" role="group" aria-label="Example projects by budget" aria-describedby="comparison-context">
        <span>Try an example</span>
        {PRESET_KEYS.map((k) => (
          <button key={k} type="button" className="calib-example" onClick={() => applyPreset(k)}>
            {"$" + PRESETS[k].budget.toLocaleString("en-US")}
          </button>
        ))}
      </div>

      {/* The discrepancy endpoint uses app.validators.ProjectInput, with a different
          budget ceiling and duration range from the saved evaluation form. */}
      <form onSubmit={handleSubmit(submit)} onChange={() => mut.reset()} className="calib-form">
        <label><span>Budget USD</span><input type="number" required min={0} max={1_000_000_000_000} step="any" {...register("budget", { valueAsNumber: true })} /></label>
        <label>
          <span>CO2 t/y</span>
          <input type="number" required {...PROJECT_NUMBERS.co2_reduction_tons_per_year}
            aria-describedby="co2-limit" {...register("co2_reduction", { valueAsNumber: true })} />
        </label>
        <label><span>Social (0-10)</span><input type="number" required min={0} max={10} step="any" {...register("social_impact", { valueAsNumber: true })} /></label>
        <label><span>Duration mo.</span><input type="number" required min={1} max={600} step="1" {...register("duration_months", { valueAsNumber: true })} /></label>
        <button type="submit" aria-describedby="comparison-context" className="primary-btn" disabled={mut.isPending}>
          {mut.isPending ? "Computing..." : "Compare models"}
        </button>
      </form>
      <p id="co2-limit" className="calib-kpi-note">
        Annual CO₂ reduction must be between 0 and {PROJECT_NUMBERS.co2_reduction_tons_per_year.max.toLocaleString("en-US")} tonnes.
      </p>

      {mut.isError && <p className="calib-alert" role="alert">{mut.error instanceof OfflineCalculationError
        ? mut.error.message : "Comparison unavailable. Check your inputs and try again."}</p>}
      {mut.isSuccess && !data && (
        <p className="calib-alert" role="alert">{response?.recommendation === "comparison_unavailable"
          ? "Comparison unavailable. A missing model reused another estimate, so the scores cannot show agreement."
          : "Comparison unavailable. The model results are incomplete or inconsistent."}</p>
      )}
      {data && (
        <section className="calib-result" aria-label="Comparison results" aria-describedby="comparison-context">
          {level ? (
            <div className={"rec-banner " + level} role="status">
              <strong className="rec-label">{LEVELS[level]}</strong>
              <span className="rec-spread">{gapLabel(data)}</span>
            </div>
          ) : <p className="calib-alert" role="status">Model sources unverified. Estimates may include repeated values.</p>}

          <div className="calib-summary">
            <div>
              <div className="calib-kpi-label">Weighted estimate</div>
              <div className="calib-figure tabular" title={SUCCESS_PROBABILITY_NOTE}>
                {weightedLabel(data)}
                <span className="calib-unvalidated">unvalidated</span>
              </div>
            </div>
            <p>This estimate uses administrative status and closing dates. It cannot confirm whether the project will meet its goals.</p>
          </div>

          <figure className="chart-wrap model-meta">
            <figcaption className="calib-chart-heading">
              <span>Per-model probability <span className="calib-unvalidated">unvalidated</span></span>
              <span className="calib-key">Weighted estimate</span>
            </figcaption>
            {MODELS.map(({ modelId, label, color }) => {
              const row = data.models[modelId];
              return (
                <div key={modelId} className="model-meta-row">
                  <span className="calib-model" title={modelId}>{label}</span>
                  <span className="calib-weight">Weight {Number((row.weight * 100).toFixed(2))}%</span>
                  <div className="calib-track" aria-hidden="true">
                    <div style={{ backgroundColor: color, width: (row.proba * 100) + "%" }} />
                    <i style={{ left: (data.consensus.weighted_proba * 100) + "%" }} />
                  </div>
                  <strong className="tabular calib-value" title={SUCCESS_PROBABILITY_NOTE}>
                    {modelLabel(row.proba)}
                  </strong>
                </div>
              );
            })}
            <p className="calib-chart-note">The scale runs from 0% to 100%. The last two estimates show the model before and after calibration.</p>
            {[0, 1].includes(data.models.calibrated_v2.proba) && (
              <p className="calib-chart-note">A calibrated estimate at the end of the scale does not make the outcome certain.</p>
            )}
          </figure>

          <div className="calib-tree">
            <span>Model standard deviation <b>{deviationLabel(data)}</b></span>
            {tree ? <>
              <span><span>Tree spread (5–95%)</span> <b>{(tree.low * 100).toFixed(1)}–{(tree.high * 100).toFixed(1)}%</b></span>
              <span>Tree standard deviation <b>{(tree.std * 100).toFixed(2)} pp</b></span>
              <span>Trees <b>{tree.count}</b></span>
              <p>Tree spread describes variation within the forest. It is <span>not a confidence interval for the outcome</span>.</p>
            </> : <p>Tree spread unavailable.</p>}
            <p>pp = percentage points.</p>
          </div>
        </section>
      )}

      {mut.isIdle && (
        <p className="calib-idle">Choose an example or enter values for this scenario to compare estimates.</p>
      )}
      <BrierReliabilityPanel />

    </div>
  );
}
