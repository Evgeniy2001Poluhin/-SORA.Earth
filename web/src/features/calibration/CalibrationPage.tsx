import { useMutation } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { immediateCalculationOptions, OfflineCalculationError } from "@/app/queryClient";
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, Cell, ReferenceLine } from "recharts";
import { calibrationApi } from "@/api/endpoints/calibration";
import type { DiscrepancyResponse, ExplainLocalRequest } from "@/api/types";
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

type PresetKey = "WEAK" | "MED" | "BIG";
const PRESETS: Record<PresetKey, FormValues> = {
  WEAK: { budget: 5000,   co2_reduction: 10,   social_impact: 2, duration_months: 3  },
  MED:  { budget: 100000, co2_reduction: 250,  social_impact: 7, duration_months: 24 },
  BIG:  { budget: 500000, co2_reduction: 1000, social_impact: 9, duration_months: 36 },
};
const PRESET_KEYS: PresetKey[] = ["WEAK", "MED", "BIG"];

const REC_STYLE: Record<string, { label: string; color: string; bg: string }> = {
  consensus:             { label: "LOW SPREAD",             color: "#2FE0A6", bg: "rgba(47,224,166,0.12)" },
  moderate_disagreement: { label: "MODERATE DISAGREEMENT", color: "#F5C84B", bg: "rgba(245,200,75,0.12)" },
  high_disagreement:     { label: "HIGH DISAGREEMENT",     color: "#EF4444", bg: "rgba(239,68,68,0.12)" },
};

const MODEL_COLOR: Record<string, string> = {
  rf_v1:         "#7AA2F7",
  stacking_v2:   "#BB9AF7",
  calibrated_v2: "#2FE0A6",
};

const fraction = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;

function usableComparison(r: DiscrepancyResponse) {
  if (!r || !Object.prototype.hasOwnProperty.call(REC_STYLE, r.recommendation)
    || typeof r.recommendation !== "string" || !fraction(r.consensus?.weighted_proba)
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
  const spread = Math.round((Math.max(...values) - Math.min(...values)) * 1e6) / 1e6;
  const level = spread > 0.15 ? "high_disagreement" : spread > 0.07 ? "moderate_disagreement" : "consensus";

  // Model rows have six decimals, but summary fields are rounded to four.
  const matches = (computed: number, reported: number) => Math.abs(computed - reported) <= 0.00005 + 1e-9;
  return level === r.recommendation && matches(weighted, r.consensus.weighted_proba)
    && matches(std, r.divergence.std) && matches(spread, r.divergence.max_spread);
}

function treeSummary(tree: DiscrepancyResponse["tree_uncertainty"]) {
  const range = tree?.ci_90;
  if (!Array.isArray(range) || range.length !== 2 || !fraction(range[0]) || !fraction(range[1])
    || range[0] > range[1] || !fraction(tree.std) || !Number.isSafeInteger(tree.n_trees)
    || (tree.n_trees ?? 0) <= 0) return null;
  return { low: range[0], high: range[1], std: tree.std, count: tree.n_trees };
}

export function CalibrationPage() {
  const { register, handleSubmit, reset } = useForm<FormValues>({
    defaultValues: PRESETS.MED,
  });
  const mut = useMutation({
    ...immediateCalculationOptions,
    mutationFn: (b: ExplainLocalRequest) => calibrationApi.discrepancy(b),
  });
  const response = mut.data;
  const data = response && usableComparison(response) ? response : null;
  const tree = data && treeSummary(data.tree_uncertainty);

  const submit = (v: FormValues) => mut.mutate(v);
  const applyPreset = (k: PresetKey) => { reset(PRESETS[k]); mut.mutate(PRESETS[k]); };

  const chartData = data ? [
    { model: "rf_v1",         proba: data.models.rf_v1.proba,         weight: data.models.rf_v1.weight, nd: data.models.rf_v1.near_deterministic },
    { model: "stacking_v2",   proba: data.models.stacking_v2.proba,   weight: data.models.stacking_v2.weight, nd: data.models.stacking_v2.near_deterministic },
    { model: "calibrated_v2", proba: data.models.calibrated_v2.proba, weight: data.models.calibrated_v2.weight, nd: data.models.calibrated_v2.near_deterministic },
  ] : [];

  const rec = data?.copied_from ? REC_STYLE[data.recommendation] : null;

  return (
    <div className="card-body" style={{ padding: 32 }}>
      <div className="eyebrow" style={{ marginBottom: 8 }}>Calibration / Model estimates</div>
      <h1 className="display" style={{ fontSize: 36, margin: "0 0 8px" }}>Do our models agree?</h1>
      <p style={{ color: "var(--muted)", fontSize: 14, marginBottom: 28 }}>
        This check compares model estimates for the same inputs. A small spread does not establish forecast accuracy.
      </p>

      <div className="calib-presets">
        {PRESET_KEYS.map((k) => (
          <button key={k} type="button" className="preset-btn" onClick={() => applyPreset(k)}>{k}</button>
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
        <button type="submit" className="primary-btn" disabled={mut.isPending}>
          {mut.isPending ? "Computing..." : "Compare models"}
        </button>
      </form>
      <p id="co2-limit" className="calib-kpi-note">
        Annual CO₂ reduction must be between 0 and {PROJECT_NUMBERS.co2_reduction_tons_per_year.max.toLocaleString("en-US")} tonnes.
      </p>

      {mut.isError && <p role="alert">{mut.error instanceof OfflineCalculationError
        ? mut.error.message : "Comparison unavailable. Check your inputs and try again."}</p>}
      {mut.isSuccess && !data && (
        <p role="alert">Comparison unavailable. Some model estimates were reused or the response is inconsistent.</p>
      )}
      {data && (
        <>
          {rec ? <div className="rec-banner" style={{ background: rec.bg, color: rec.color, borderColor: rec.color }}>
            <span className="rec-dot" style={{ background: rec.color }} />
            <span className="rec-label">{rec.label}</span>
            <span className="rec-spread">max spread: {(data.divergence.max_spread * 100).toFixed(1)}% / std: {(data.divergence.std * 100).toFixed(2)}%</span>
          </div> : <p role="status">Model sources unverified. Estimates may include repeated values.</p>}

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 170px), 1fr))", gap: 16, marginTop: 20, marginBottom: 24 }}>
            <div className="kpi"><div className="kpi-lbl">Weighted proba</div><div className="kpi-val tabular" title={SUCCESS_PROBABILITY_NOTE}>{(data.consensus.weighted_proba * 100).toFixed(1)}%<span className="calib-unvalidated">unvalidated</span></div></div>
            {tree ? <>
              <div className="kpi"><div className="kpi-lbl">Tree spread (5–95%)</div><div className="kpi-val tabular" style={{ fontSize: 16 }}>{(tree.low * 100).toFixed(1)}-{(tree.high * 100).toFixed(1)}%</div><div className="calib-kpi-note">not a confidence interval for the outcome</div></div>
              <div className="kpi"><div className="kpi-lbl">Tree std</div><div className="kpi-val tabular">{(tree.std * 100).toFixed(2)}%</div></div>
              <div className="kpi"><div className="kpi-lbl">N trees</div><div className="kpi-val tabular">{tree.count}</div></div>
            </> : <p>Tree spread unavailable.</p>}
          </div>

          <div className="eyebrow" style={{ marginBottom: 12 }}>Per-model probability <span className="calib-unvalidated" style={{ margin: 0 }}>unvalidated</span></div>
          <div className="chart-wrap">
            <ResponsiveContainer width="100%" height={280} minWidth={1} minHeight={1}>
              <BarChart data={chartData} margin={{ top: 16, right: 24, left: 0, bottom: 8 }}>
                <XAxis dataKey="model" stroke="#8aa" tick={{ fontSize: 12 }} />
                <YAxis stroke="#8aa" domain={[0, 1]} tick={{ fontSize: 12 }} tickFormatter={(v) => (v * 100).toFixed(0) + "%"} />
                <Tooltip contentStyle={{ background: "var(--bg-1)", border: "1px solid #234", borderRadius: 8, fontSize: 12 }} formatter={(v: unknown) => (Number(v) * 100).toFixed(2) + "%"} />
                <ReferenceLine y={data.consensus.weighted_proba} stroke="#2FE0A6" strokeDasharray="4 4" />
                <Bar dataKey="proba" radius={[6, 6, 0, 0]}>
                  {chartData.map((d) => (<Cell key={d.model} fill={MODEL_COLOR[d.model] ?? "#7AA2F7"} />))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>

          <div className="model-meta">
            {chartData.map((d) => (
              <div key={d.model} className="model-meta-row">
                <span className="model-dot" style={{ background: MODEL_COLOR[d.model] }} />
                <span className="mono">{d.model}</span>
                <span className="tabular muted" title={SUCCESS_PROBABILITY_NOTE}>proba {(d.proba * 100).toFixed(2)}%{d.nd && <span title="Почти бинарный прогноз (0/1)"> ≈det</span>}</span>
                <span className="tabular muted">weight {(d.weight * 100).toFixed(0)}%</span>
              </div>
            ))}
          </div>
        </>
      )}

      {mut.isIdle && (
        <div className="placeholder">Click a preset or fill the form to compare models</div>
      )}
      <BrierReliabilityPanel />

    </div>
  );
}
