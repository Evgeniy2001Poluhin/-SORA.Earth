import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { ApiError } from "@/api/client";
import { reportApi } from "@/api/endpoints/report";
import { usePdfDownload } from "@/lib/usePdfDownload";
import { historyApi, linkedOriginalId, type HistoryItem } from "@/api/endpoints/history";
import { formatSavedAt } from "@/lib/formatSavedAt";
import { useAuth } from "@/store/auth";
import { calculationModelText, isFormulaProbability, isRecordedModelIdentity } from "../evaluate/calculationModel";
import {
  FORMULA_PROBABILITY_LABEL, FORMULA_PROBABILITY_NOTE, SUCCESS_PROBABILITY_LABEL,
  SUCCESS_PROBABILITY_NOTE, UNRECORDED_PROBABILITY_LABEL,
} from "../evaluate/successProbabilityNote";
import "./compare.css";

const SCORES = [
  ["total_score", "Total ESG index"],
  ["environment_score", "Environment"],
  ["social_score", "Social"],
  ["economic_score", "Economic"],
] as const;

const BASE_INPUTS = [
  ["budget", "Budget", "USD"],
  ["co2_reduction", "CO₂ reduction", "tCO2e/year"],
  ["social_impact", "Social impact", "score 0-10"],
  ["duration_months", "Duration", "months"],
] as const;

const INPUT_LABELS = new Map<string, string>([
  ...BASE_INPUTS.map(([key, label]): [string, string] => [key, label]),
  ["category", "Category"],
  ["country", "Country"],
  ["co2_per_capita", "CO₂ per capita"],
  ["renewable_share", "Renewable share"],
  ["gdp_per_capita", "GDP per capita"],
  ["forest_area", "Forest area"],
  ["industrial_share", "Industrial share"],
  ["energy_intensity", "Energy intensity"],
  ["political_stability", "Political stability"],
  ["rule_of_law", "Rule of law"],
]);

const numberFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 20 });
const NOT_RECORDED = "Not recorded";
const UNAVAILABLE = "Saved comparison unavailable.";

type RecordedInput = { value: number | string; unit: string };

function recordedInputs(row: HistoryItem) {
  const values = new Map<string, RecordedInput>();
  for (const [key, , unit] of BASE_INPUTS) {
    const value = row[key];
    if (typeof value === "number" && Number.isFinite(value)) values.set(key, { value, unit });
  }
  // Prefer inputs explicitly captured by the assessment. Legacy records can
  // still show their stored columns without borrowing current settings.
  const inputs = row.calculation_provenance?.inputs;
  if (Array.isArray(inputs)) {
    for (const { name, value, unit } of inputs) {
      if ((typeof value === "number" && Number.isFinite(value)) || (typeof value === "string" && value.trim())) {
        values.set(name, { value, unit: unit ?? "" });
      }
    }
  }
  return values;
}

function inputText(input: RecordedInput | undefined) {
  if (!input) return NOT_RECORDED;
  const value = typeof input.value === "number" ? numberFormat.format(input.value) : input.value;
  return input.unit ? value + " " + input.unit : value;
}

function scoreText(score: number | null) {
  return typeof score === "number" && Number.isFinite(score) ? score.toFixed(2) : NOT_RECORDED;
}

function scoreChange(original: number | null, variant: number | null) {
  if (typeof original !== "number" || !Number.isFinite(original)
    || typeof variant !== "number" || !Number.isFinite(variant)) return "—";

  const change = variant - original;
  if (Math.abs(change) < 0.005) return "0.00";
  return (change > 0 ? "+" : "") + change.toFixed(2);
}

function methodologySignature(row: HistoryItem) {
  const snapshot = row.calculation_provenance;
  const method = snapshot?.methodology;
  if (snapshot?.schema_version !== 1 || !method?.id || !method.calculation_kind || !method.weights) return null;
  const { environment, social, economic } = method.weights;
  if (![environment, social, economic].every(Number.isFinite)) return null;
  const weights = Object.entries(method.weights).sort(([a], [b]) => a.localeCompare(b));
  if (!weights.every(([, weight]) => Number.isFinite(weight))) return null;
  return JSON.stringify([method.id, method.calculation_kind, weights]);
}

function probabilitySource(row: HistoryItem) {
  const model = row.calculation_provenance?.model;
  const formula = isFormulaProbability(model?.identity, model?.status);
  const identity = model?.status === "confirmed" && !formula && isRecordedModelIdentity(model.identity)
    ? model.identity : undefined;
  return { formula, identity };
}

function RecordCard({ label, row }: { label: string; row: HistoryItem }) {
  const { formula, identity } = probabilitySource(row);
  return (
    <section className="card cmp-col cmp-saved-card">
      <h2>{label}</h2>
      <Link to={"/evaluate?snapshot=" + row.id}>{row.name ?? "Unnamed evaluation"}</Link>
      <dl>
        <div><dt>Saved</dt><dd>{formatSavedAt(row)}</dd></div>
        <div><dt>Methodology</dt><dd>{row.calculation_provenance?.methodology?.id ?? NOT_RECORDED}</dd></div>
        <div><dt title={formula ? FORMULA_PROBABILITY_NOTE : SUCCESS_PROBABILITY_NOTE}>
          {formula ? FORMULA_PROBABILITY_LABEL : identity ? SUCCESS_PROBABILITY_LABEL : UNRECORDED_PROBABILITY_LABEL}
        </dt><dd>{row.success_probability != null && Number.isFinite(row.success_probability)
          ? scoreText(row.success_probability) + "%" : NOT_RECORDED}</dd></div>
        <div><dt>Model used</dt><dd>{calculationModelText(identity, formula ? "not_applicable" : undefined)}</dd></div>
      </dl>
    </section>
  );
}

function Comparison({ original, variant }: { original: HistoryItem; variant: HistoryItem }) {
  const { download, pending, error } = usePdfDownload();
  const baseInputs = recordedInputs(original);
  const variantInputs = recordedInputs(variant);
  const fields = [...new Set([...baseInputs.keys(), ...variantInputs.keys()])].filter(name => {
    const before = baseInputs.get(name);
    const after = variantInputs.get(name);
    return before?.value !== after?.value || before?.unit !== after?.unit;
  });

  const baseMethod = methodologySignature(original);
  const variantMethod = methodologySignature(variant);
  const comparable = baseMethod !== null && baseMethod === variantMethod;
  const baseProbability = probabilitySource(original);
  const variantProbability = probabilitySource(variant);
  const probabilityNote = baseProbability.formula !== variantProbability.formula
    ? "The probability sources differ between the records."
    : !baseProbability.formula && (!baseProbability.identity || !variantProbability.identity)
      ? "A shared model identity could not be verified."
      : baseProbability.identity !== variantProbability.identity
        ? "The probabilities came from different recorded models."
        : null;

  return (
    <>
      <div className="cmp-report-actions">
        <button type="button" className="btn-primary" disabled={pending}
          onClick={() => void download(signal => reportApi.comparisonPdf(variant.id, { signal }),
            "SORA_Comparison_" + variant.id + ".pdf")}>
          {pending ? "Preparing report…" : "Download comparison PDF"}
        </button>
        {error && <p role="alert">{error}</p>}
      </div>
      <div className="cmp-grid">
        <RecordCard label="Original" row={original} />
        <RecordCard label="Variant" row={variant} />
      </div>
      {probabilityNote && <p className="cmp-notice">{probabilityNote}</p>}
      <section className="card cmp-col cmp-saved-table" aria-labelledby="saved-comparison-scores">
        <h2 id="saved-comparison-scores">ESG scores</h2>
        {!comparable && <p className="cmp-notice">{baseMethod && variantMethod
          ? "Recorded methodologies or weights differ. Score changes are unavailable."
          : "Comparable methodology details are missing. Score changes are unavailable."}</p>}
        <table aria-labelledby="saved-comparison-scores">
          <thead><tr><th scope="col">Score</th><th scope="col">Original</th><th scope="col">Variant</th>
            <th scope="col">Change</th></tr></thead>
          <tbody>{SCORES.map(([key, label]) => (
            <tr key={key}><th scope="row">{label}</th><td>{scoreText(original[key])}</td><td>{scoreText(variant[key])}</td>
              <td>{comparable ? scoreChange(original[key], variant[key]) : "—"}</td></tr>
          ))}</tbody>
        </table>
      </section>
      <section className="card cmp-col cmp-saved-table" aria-labelledby="saved-comparison-inputs">
        <h2 id="saved-comparison-inputs">Changed inputs</h2>
        {fields.length ? <table aria-labelledby="saved-comparison-inputs">
          <thead><tr><th scope="col">Input</th><th scope="col">Original</th><th scope="col">Variant</th></tr></thead>
          <tbody>{fields.map(name => (
            <tr key={name}><th scope="row">{INPUT_LABELS.get(name) ?? name.replace(/_/g, " ")}</th>
              <td>{inputText(baseInputs.get(name))}</td><td>{inputText(variantInputs.get(name))}</td></tr>
          ))}</tbody>
        </table> : <p className="cmp-notice">No differences in the recorded inputs.</p>}
      </section>
    </>
  );
}

export function SavedComparisonPage() {
  const { variantId } = useParams();
  const id = variantId && /^[1-9]\d*$/.test(variantId) ? Number(variantId) : null;
  const valid = id !== null && Number.isSafeInteger(id);
  const user = useAuth(s => s.user);
  const epoch = useAuth(s => s.epoch);
  const phase = useAuth(s => s.phase);
  const query = useQuery({
    queryKey: ["history", "saved-comparison", user?.user_id, epoch, id],
    enabled: valid && phase === "ready" && user !== null,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      if (!valid) return null;
      const variant = await historyApi.getById(id, { signal });
      if (variant?.id !== id) return null;
      const originalId = linkedOriginalId(variant);
      if (originalId === null) return null;
      const original = await historyApi.getById(originalId, { signal });
      return original?.id === originalId ? { variant, original } : null;
    },
  });
  const denied = query.error instanceof ApiError && [401, 403, 404].includes(query.error.status);

  return (
    <div className="cmp-page">
      <header className="cmp-hero">
        <h1 className="display">Saved comparison</h1>
        <p>Changes show the variant minus the original using the stored results.</p>
        <Link to="/history">Back to history</Link>
      </header>
      {!valid ? <p role="alert">{UNAVAILABLE}</p>
        : phase !== "ready" ? <p role="status">Loading saved comparison…</p>
        : !user ? <p role="alert"><Link to="/login">Sign in</Link> to open a saved comparison.</p>
        : query.isFetching || query.isPending ? <p role="status">Loading saved comparison…</p>
        : denied || (!query.isError && !query.data) ? <p role="alert">{UNAVAILABLE}</p>
        : query.isError ? <><p role="alert">Could not load the saved comparison.</p>
          <button type="button" className="btn-primary" onClick={() => void query.refetch()}>Retry</button></>
        : query.data && <Comparison key={user.user_id + ":" + epoch + ":" + id} {...query.data} />}
    </div>
  );
}
