import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { ReadTimeoutError } from "@/api/client";
import { evaluateApi, UnexpectedSaveError } from "@/api/endpoints/evaluate";
import type { EvaluateRequest, EvaluateResponse, EvaluateProjectRequest } from "@/api/types";
import { immediateCalculationOptions, OfflineCalculationError } from "@/app/queryClient";
import { formatProjectInput, isEsgScore } from "@/lib/format";
import { calculationModelText, probabilitySource } from "../evaluate/calculationModel";
import {
  isProbabilityPercent, FORMULA_PROBABILITY_LABEL, FORMULA_PROBABILITY_NOTE,
  SUCCESS_PROBABILITY_LABEL, SUCCESS_PROBABILITY_NOTE,
  UNRECORDED_PROBABILITY_LABEL, UNRECORDED_PROBABILITY_NOTE,
} from "../evaluate/successProbabilityNote";
import { PROJECT_NUMBERS, validProjectNumbers, type ProjectNumber } from "@/lib/projectNumbers";
import "./compare.css";
import { ProjectPoints } from "../evaluate/ProjectPoints";
import { projectPoints } from "../evaluate/scoreContributions";

const PRESETS: { id: string; label: string; body: EvaluateRequest & { category: string } }[] = [
  { id: "solar",  label: "Solar",        body: { project_name: "Solar Farm", category: "Solar Energy",   country: "Sweden",  budget_usd: 150000, co2_reduction_tons_per_year: 120, social_impact_score: 9, project_duration_months: 18 } },
  { id: "wind",   label: "Wind",         body: { project_name: "Offshore Wind", category: "Wind Energy", country: "Germany", budget_usd: 280000, co2_reduction_tons_per_year: 310, social_impact_score: 8, project_duration_months: 24 } },
  { id: "refo",   label: "Reforest",     body: { project_name: "Boreal", category: "Reforestation",       country: "Canada",  budget_usd: 80000,  co2_reduction_tons_per_year: 200, social_impact_score: 7, project_duration_months: 36 } },
  { id: "water",  label: "Water",        body: { project_name: "Water Grid", category: "Water Treatment",   country: "Spain",   budget_usd: 120000, co2_reduction_tons_per_year: 60,  social_impact_score: 9, project_duration_months: 20 } },
];

type Side = "A" | "B";

// The calculation returns scores to hundredths. Use the same precision
// for the two cards, the signed B − A differences and the higher score.
const hundredths = (n: number) => Math.round(n * 100);
const change = (a: number, b: number) => (hundredths(b) - hundredths(a)) / 100;
const points = (n: number) => (hundredths(n) / 100).toFixed(2).replace(/(\.\d)0$/, "$1");
const signed = (n: number) => (n > 0 ? "+" : "") + points(n);

function Field(props: { label: string; value: number; onChange: (v: number) => void; field: ProjectNumber }) {
  return (
    <label className="cmp-field">
      <span>{props.label}</span>
      <input type="number" value={Number.isFinite(props.value) ? props.value : ""} required {...PROJECT_NUMBERS[props.field]}
        onChange={e => props.onChange(e.currentTarget.valueAsNumber)} />
    </label>
  );
}

function PresetRow(props: { active: string; onPick: (b: EvaluateRequest, id: string) => void }) {
  return (
    <div className="cmp-presets">
      {PRESETS.map(p => (
        <button type="button" key={p.id} aria-pressed={p.id === props.active} className={"cmp-chip" + (p.id === props.active ? " active" : "")}
          onClick={() => props.onPick(p.body, p.id)}>{p.label}</button>
      ))}
    </div>
  );
}

function Bar(props: { label: string; v: number; tone: string }) {
  const value = hundredths(props.v) / 100;
  return (
    <div className="cmp-metric" role="meter" aria-label={props.label}
      aria-valuenow={value} aria-valuemin={0} aria-valuemax={100}>
      <div className="cmp-metric-head"><span>{props.label}</span><span className="tabular">{points(value)}</span></div>
      <div className="cmp-track"><span className={"cmp-fill " + props.tone} style={{ width: value + "%" }} /></div>
    </div>
  );
}

function Difference({ label, value }: { label: string; value: number }) {
  const tone = value === 0 ? "neutral" : value > 0 ? "pos" : "neg";
  return <div><span>{label}</span><b className={tone}>{signed(value)}</b></div>;
}

function ResultCard(props: { side: Side; result: EvaluateResponse | undefined; loading: boolean; isWinner?: boolean; delta?: number }) {
  const r = props.result;
  if (props.loading) return <div className="cmp-result loading">Running…</div>;
  // `{}` is truthy, so this guard used to pass an empty 200 straight to
  // `r.total_score.toFixed(1)` and take the page down (#236). Guarded on
  // the score itself: a comparison with no score is not a result.
  if (!r || r.total_score == null) return null;
  const { formula, identity } = probabilitySource(r.calculation_provenance, r.model_identity);
  const label = formula ? FORMULA_PROBABILITY_LABEL : identity ? SUCCESS_PROBABILITY_LABEL : UNRECORDED_PROBABILITY_LABEL;
  const note = formula ? FORMULA_PROBABILITY_NOTE : identity ? SUCCESS_PROBABILITY_NOTE : UNRECORDED_PROBABILITY_NOTE;
  const risk = r.risk_level.toLowerCase();
  const tone = risk === "low" || risk === "high" ? risk : "med";
  return (
    <div className={"cmp-result" + (props.isWinner ? " is-winner" : "")}>
      <div className="cmp-score-row">
        <div className="cmp-score tabular">{points(r.total_score)}</div>
        <span className={"cmp-risk " + tone}>{r.risk_level} risk</span>
      </div>
      <div className="cmp-score-sub">/ 100 · ESG SCORE</div>
      <Bar label="Environment" v={r.environment_score} tone="env" />
      <Bar label="Social"      v={r.social_score}      tone="soc" />
      <Bar label="Economic"    v={r.economic_score}    tone="eco" />
      <ProjectPoints row={r} />
      {/* Keep the index separate from the model estimate below it. */}
      {props.isWinner && <span className="cmp-winner-badge">Project {props.side} · Higher ESG index · Δ (B − A) {signed(props.delta ?? 0)}</span>}
      <div className="cmp-estimate">
        <strong>{label} · {points(r.success_probability)}%</strong>
        {identity && <div>{calculationModelText(identity)}</div>}
        <p>{note}</p>
      </div>
    </div>
  );
}

function useSide(initial: EvaluateRequest, presetId: string) {
  const [{ form, revision }, update] = useState({ form: initial, revision: 0 });
  const [active, setActive] = useState(presetId);
  const setForm = (next: EvaluateRequest) => {
    update(previous => ({ form: next, revision: previous.revision + 1 }));
    setActive("custom");
  };
  return { form, revision, setForm, active, setActive };
}

type PairInputs = Record<Side, EvaluateProjectRequest>;

function PhysicalComparison({ A, B }: PairInputs) {
  const a = A.co2_reduction_tons_per_year, b = B.co2_reduction_tons_per_year;
  const capped = a !== b && Math.max(a, b) > 500;
  const differentBudget = A.budget_usd !== B.budget_usd;
  if (!capped && !differentBudget) return null;
  return (
    <div className="cmp-diff-note" aria-label="Submitted project inputs" role="group">
      {differentBudget && <>Budget (A → B) ${formatProjectInput(A.budget_usd)} → ${formatProjectInput(B.budget_usd)}. </>}
      CO₂ reduction (A → B) {formatProjectInput(a)} → {formatProjectInput(b)} t/yr.{" "}
      {capped && <>The formula caps the CO₂ input at 500 t/yr.
        {" "}Values used (A → B) {formatProjectInput(Math.min(a, 500))} → {formatProjectInput(Math.min(b, 500))} t/yr. </>}
      {differentBudget && "A larger budget can raise the economic score even if the project saves no additional CO₂."}
    </div>
  );
}

type PairRun = { inputs: PairInputs; revisions: Record<Side, number> };
type SideAnswer = { result: EvaluateResponse; error?: never } | { result?: never; error: string };

function usableResult(value: unknown): value is EvaluateResponse {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return [r.total_score, r.environment_score, r.social_score, r.economic_score].every(isEsgScore)
    && isProbabilityPercent(r.success_probability)
    && typeof r.risk_level === "string" && ["low", "med", "medium", "high"].includes(r.risk_level.toLowerCase());
}
function sideAnswer(answer: PromiseSettledResult<EvaluateResponse>): SideAnswer {
  if (answer.status === "rejected") {
    if (answer.reason instanceof ReadTimeoutError) return { error: "Calculation timed out. Run both again." };
    return { error: answer.reason instanceof UnexpectedSaveError ? answer.reason.message : "Calculation failed. Run both again." };
  }
  return usableResult(answer.value) ? { result: answer.value } : { error: "The calculation response is incomplete or invalid. Run both again." };
}
function validInputs(form: EvaluateRequest): boolean {
  return Boolean(form.project_name.trim() && form.country.trim()) && validProjectNumbers(form);
}
const payload = (form: EvaluateRequest): EvaluateProjectRequest => ({ ...form, region: form.country });

export function ComparePage() {
  const A = useSide(PRESETS[0].body, "solar");
  const B = useSide(PRESETS[1].body, "wind");

  const running = useRef(false);
  const [inputProblem, setInputProblem] = useState(false);
  // One result envelope per submitted pair. A partial failure must never pair
  // a fresh answer with a score left over from an earlier comparison.
  const comparison = useMutation({
    ...immediateCalculationOptions,
    mutationFn: async ({ inputs, revisions }: PairRun) => {
      const [a, b] = await Promise.allSettled([
        evaluateApi.evaluate(inputs.A), evaluateApi.evaluate(inputs.B),
      ]);
      return { inputs, revisions, A: sideAnswer(a), B: sideAnswer(b) };
    },
  });
  const launch = () => {
    if (running.current) return;
    running.current = true;
    void comparison.mutateAsync({ inputs: { A: payload(A.form), B: payload(B.form) }, revisions: { A: A.revision, B: B.revision } })
      .catch(() => { /* Unexpected batch failures are rendered below. */ })
      .finally(() => { running.current = false; });
  };
  const runBoth = () => {
    if (running.current) return;
    if (!validInputs(A.form) || !validInputs(B.form)) { setInputProblem(true); return; }
    setInputProblem(false);
    launch();
  };
  // Run the valid initial presets once on mount; launch reads current form state
  // and re-running it on every render would restart the batch in a loop.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { launch(); }, []);

  const batch = comparison.data;
  const currentA = batch && A.revision === batch.revisions.A;
  const currentB = batch && B.revision === batch.revisions.B;
  const ra = !comparison.isPending && currentA ? batch?.A.result : undefined;
  const rb = !comparison.isPending && currentB ? batch?.B.result : undefined;
  const diff = useMemo(() => {
    if (!ra || !rb) return null;
    return {
      total: change(ra.total_score, rb.total_score),
      env: change(ra.environment_score, rb.environment_score),
      soc: change(ra.social_score, rb.social_score),
      eco: change(ra.economic_score, rb.economic_score),
    };
  }, [ra, rb]);

  const winnerSide = diff && diff.total !== 0 ? (diff.total > 0 ? "B" : "A") : null;
  const renderColumn = (side: Side, S: ReturnType<typeof useSide>, title: string) => (
    <section aria-label={`Project ${side}`} className={"card cmp-col" + (winnerSide === side ? " col-winner" : "")}>
      <header className="cmp-col-head">
        <label className="cmp-identity">
          <span className="eyebrow">{title}</span>
          <input aria-label={`Project ${side} name`} className="cmp-name" placeholder="Name your project"
            value={S.form.project_name} onChange={e => S.setForm({ ...S.form, project_name: e.target.value })} />
          <span className="cmp-pencil" aria-hidden="true">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M15 5l4 4M4 20l4.8-1L20 7.8a2.8 2.8 0 0 0-4-4L4.9 15z" />
            </svg>
          </span>
        </label>
      </header>
      <PresetRow active={S.active} onPick={(b, id) => { S.setForm(b); S.setActive(id); }} />
      <div className="cmp-fields">
        <label className="cmp-field"><span>Category</span>
          <input value={S.form.category ?? ""} onChange={e => S.setForm({ ...S.form, category: e.target.value || null })} />
        </label>
        <label className="cmp-field"><span>Country</span>
          <input value={S.form.country} onChange={e => S.setForm({ ...S.form, country: e.target.value })} />
        </label>
        <Field label="Budget (USD)" value={S.form.budget_usd}                  onChange={v => S.setForm({ ...S.form, budget_usd: v })} field="budget_usd" />
        <Field label="CO2 (t/yr)"   value={S.form.co2_reduction_tons_per_year} onChange={v => S.setForm({ ...S.form, co2_reduction_tons_per_year: v })} field="co2_reduction_tons_per_year" />
        <Field label="Social (1-10)" value={S.form.social_impact_score}        onChange={v => S.setForm({ ...S.form, social_impact_score: v })} field="social_impact_score" />
        <Field label="Duration (mo)" value={S.form.project_duration_months}    onChange={v => S.setForm({ ...S.form, project_duration_months: v })} field="project_duration_months" />
      </div>
      {!comparison.isPending && batch && !(side === "A" ? currentA : currentB) && (
        <p className="cmp-notice" role="status">Inputs changed. Run both again to update this result.</p>
      )}
      {!comparison.isPending && (side === "A" ? currentA : currentB) && batch?.[side].error && (
        <p className="cmp-notice" role="alert" aria-label={`Project ${side}`}>{batch[side].error}</p>
      )}
      <ResultCard side={side} result={side === "A" ? ra : rb} loading={comparison.isPending} isWinner={winnerSide === side} delta={diff?.total ?? 0} />
    </section>
  );

  return (
    <div className="cmp-page">
      <div className="cmp-hero">
        <h1 className="display">Compare two ESG projects.</h1>
        <p>Run them side-by-side and see the gap on every axis. Each project is scored by its own request; the page does not check that both were scored by the same model.</p>
        <button className="btn-primary" onClick={runBoth} disabled={comparison.isPending}>Run both</button>
        <p>This page requests calculations without saving. Editing either project requires a new comparison.</p>
        {inputProblem && <p role="alert">Check both projects: name and country are required; budget 1,000–100,000,000,000 USD, CO₂ 0–10,000 t/yr, social impact 1–10, duration 1–120 whole months.</p>}
        {comparison.isError && (
          <p role="alert">{comparison.error instanceof OfflineCalculationError
            ? "Comparison was not sent because the browser was offline. Reconnect and run both again."
            : "Comparison failed. Run both again."}</p>
        )}
      </div>

      <div className="cmp-grid">
        {renderColumn("A", A, "PROJECT A")}
        {renderColumn("B", B, "PROJECT B")}
      </div>

      {diff && (
        <div className={"cmp-diff " + (winnerSide ? "winner-" + winnerSide : "")}>
          <div className="cmp-diff-head">
            <span className="eyebrow">DIFFERENCE</span>
            {winnerSide ? (
              <span>Higher ESG index: {batch?.inputs[winnerSide].project_name} · Δ (B − A) {signed(diff.total)}</span>
            ) : <span>Tie on ESG index</span>}
          </div>
          <div className="cmp-diff-axes">
            <Difference label="Environment" value={diff.env} />
            <Difference label="Social" value={diff.soc} />
            <Difference label="Economic" value={diff.eco} />
            <Difference label="Total" value={diff.total} />
          </div>
          <div className="cmp-diff-note">Δ = B − A in index points. Positive values are higher for B, negative values are higher for A. Zero means no difference at the displayed precision.</div>
          {batch && ra && rb && projectPoints(ra) && projectPoints(rb) && <PhysicalComparison {...batch.inputs} />}
        </div>
      )}
    </div>
  );
}
