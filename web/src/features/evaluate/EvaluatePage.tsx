import { usableExplanation } from "@/api/forestExplanation";
import { ProjectPoints } from "./ProjectPoints";
import { projectReferences, recordedMultiplier } from "./projectReferences";
import { economicLimit, projectPoints } from "./scoreContributions";
import {
  calculationModelText, compareModelPrediction, probabilitySource, type ProbabilitySource,
  CALCULATION_MODEL_NOTE,
} from "./calculationModel";
import { ProjectNumberFields } from "@/components/ProjectNumberFields";
import { validProjectNumbers } from "@/lib/projectNumbers";
import { formatSavedAt } from "@/lib/formatSavedAt";
import { reportApi } from "../../api/endpoints/report";
import Combobox from "../../components/Combobox";
import CountryRanking from "./CountryRanking";
import MonteCarlo from "./MonteCarlo";
import { SaveRecovery } from "./SaveRecovery";
import { WhatIf } from "./WhatIf";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { canRetryHistoryRead, historyApi, IncompleteHistoryError, linkedOriginalId, repeatedNames } from "@/api/endpoints/history";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { motion } from "framer-motion";
import { evaluateApi, evaluationCountriesQuery, SaveNotConfirmedError, UnexpectedSaveError } from "@/api/endpoints/evaluate";
import type { EvaluateRequest, EvaluateResponse, ExplainResponse, RiskLevel } from "@/api/types";
import { ApiError, ReadTimeoutError } from "@/api/client";
import { useAuth } from "@/store/auth";
import { saveAccess } from "@/app/access";
import { isSessionEnded } from "@/lib/session";
import { immediateCalculationOptions, immediateSaveOptions, OfflineCalculationError, OfflineSaveError } from "@/app/queryClient";
import { usePdfDownload } from "@/lib/usePdfDownload";
import { UncertaintyCard } from "./UncertaintyCard";
import {
  FORMULA_PROBABILITY_LABEL, FORMULA_PROBABILITY_NOTE, SUCCESS_PROBABILITY_LABEL, SUCCESS_PROBABILITY_NOTE,
  UNRECORDED_PROBABILITY_LABEL, UNRECORDED_PROBABILITY_NOTE, isProbabilityPercent, recordedProbability,
} from "./successProbabilityNote";
import { useServiceSnapshot } from "./useServiceHealth";
import { HealthPill } from "./HealthPill";
import { fmtMoney, formatProjectInput, clamp, isEsgScore, recordedScore } from "@/lib/format";
import "./evaluate.css";
import type { CalculationProvenance, HistoryItem, ProvenanceValue } from "@/api/endpoints/history";

const PRESETS: { id:string; label:string; body:EvaluateRequest & { category: string } }[] = [
  { id:"solar",  label:"Solar Energy",     body:{ project_name:"Solar Farm", category:"Solar Energy",           country:"Sweden",  budget_usd:150000, co2_reduction_tons_per_year:340, social_impact_score:9, project_duration_months:18 } },
  { id:"wind",   label:"Wind Farm",        body:{ project_name:"Offshore Wind", category:"Wind Energy",        country:"Germany", budget_usd:280000, co2_reduction_tons_per_year:620, social_impact_score:8, project_duration_months:24 } },
  { id:"refo",   label:"Reforestation",    body:{ project_name:"Boreal Reforestation", category:"Reforestation", country:"Canada",  budget_usd:80000,  co2_reduction_tons_per_year:280, social_impact_score:7, project_duration_months:36 } },
  { id:"water",  label:"Water Treatment",  body:{ project_name:"Urban Water Grid", category:"Water Treatment",     country:"Spain",   budget_usd:120000, co2_reduction_tons_per_year:180, social_impact_score:9, project_duration_months:20 } },
  { id:"ev",     label:"EV Infrastructure",body:{ project_name:"Fast-Charge Network", category:"EV Infrastructure",  country:"France",  budget_usd:450000, co2_reduction_tons_per_year:780, social_impact_score:7, project_duration_months:28 } },
  { id:"waste",  label:"Waste Recycling",  body:{ project_name:"Circular Materials", category:"Waste Recycling",   country:"Italy",   budget_usd:95000,  co2_reduction_tons_per_year:240, social_impact_score:8, project_duration_months:16 } },
  {
    id: "pilot-solar",
    label: "Pilot solar example",
    body: {
      project_name: "Пилот — солнечная станция",
      country: "Germany",
      category: "Solar Energy",
      budget_usd: 100000,
      co2_reduction_tons_per_year: 150,
      social_impact_score: 7,
      project_duration_months: 24,
    },
  },
];
const riskTone: Record<RiskLevel,string> = { Low:"low", Medium:"med", High:"high" };
class EvaluationIdMismatchError extends Error {}
const MISSING_TOTAL_SCORE = "The response did not include a usable ESG score.";

/** What one Calculate or Calculate-and-save produced: the inputs actually
 *  submitted, the answer to that very call, and whether the server confirmed a
 *  save. The result card, What-If and the PDF read these, never the form, which
 *  the user may have edited since. */
type SaveState = { kind: "none" } | { kind: "saved"; id: number };
interface Run { revision: number; inputs: EvaluateRequest & { region: string }; result: EvaluateResponse; save: SaveState }

const INPUT_LABELS: Record<keyof EvaluateRequest, string> = {
  project_name: "project name",
  country: "country",
  category: "category",
  budget_usd: "budget",
  co2_reduction_tons_per_year: "CO₂ reduction",
  social_impact_score: "social impact",
  project_duration_months: "duration",
};

const INPUT_FIELDS = Object.keys(INPUT_LABELS) as (keyof EvaluateRequest)[];

type SubmitProblem = string | { unconfirmed: string };

/** Why a save cannot be shown as saved. No id, and no claim either way unless the server made one. */
function saveFailure(e: unknown): SubmitProblem {
  if (e instanceof OfflineSaveError) return e.message;
  if (e instanceof ApiError) {
    if (e.status === 401) return "Sign in to save evaluations.";
    if (e.status === 403) return "Saving is not available for your role.";
    if (e.status === 422) return "The evaluation was not saved: the server refused the inputs.";
  }
  // A dropped connection, a 5xx (possibly from a proxy after the commit), or an
  // answer short of 201 + saved + id: the row may exist. Say so, and retry nothing.
  if (e instanceof ReadTimeoutError) {
    return { unconfirmed: "Save not confirmed. The reply timed out. Check your history before saving again." };
  }
  const detail = e instanceof SaveNotConfirmedError ? " (" + e.message + ")" : "";
  return { unconfirmed: "Save not confirmed. Check your history before saving again." + detail };
}

function simulationFailure(error: unknown, requested?: number): "no_scores" | "unconfirmed" | "timeout" {
  if (error instanceof ReadTimeoutError) return "timeout";
  if (!(error instanceof ApiError) || error.status !== 503 || !requested) return "unconfirmed";
  const body = error.body as Record<string, unknown> | null;
  return body?.status === "unavailable" && body.reason_code === "no_successful_runs"
    && body.requested === requested && body.n === 0 && body.failed === requested
    ? "no_scores" : "unconfirmed";
}

export function EvaluatePage() {
  const [params] = useSearchParams();
  const requested = params.has("snapshot") ? [] : params.getAll("country");
  return <EvaluationWorkspace key={JSON.stringify(requested)} requested={requested} />;
}

function EvaluationWorkspace({ requested }: { requested: string[] }) {
  const {
    data: catalogue, isError: countryError, error: catalogueError,
    isPaused: countriesPaused, isFetching: checkingCountries, refetch: reloadCountries,
  } = useQuery(evaluationCountriesQuery);
  // A stale query still exposes its previous answer during a refresh. Don't
  // use that list to select a map country or offer alternatives until checked.
  const countries = checkingCountries || countriesPaused || countryError ? undefined : catalogue;
  const qc = useQueryClient();
  const user = useAuth((s) => s.user);
  const phase = useAuth((s) => s.phase);
  const epoch = useAuth((s) => s.epoch);
  const canSave = saveAccess(user);
  // Use only canonical names from the calculation API. An unknown, repeated
  // or still-loading map selection must never silently submit the sample country.
  const fromMap = requested.length > 0;
  // Undefined keeps the map binding live while other fields change. A manual
  // country, a preset or a saved record (including "") takes precedence.
  const [draft, setForm] = useState<Omit<EvaluateRequest, "country"> & {country: string | undefined}>(() =>
    fromMap ? { ...PRESETS[0].body, country: undefined } : PRESETS[0].body);
  const picked = requested.length === 1 && countries && Object.hasOwn(countries, requested[0])
    ? requested[0] : "";
  const form: EvaluateRequest = { ...draft, country: draft.country ?? picked };
  const [activePreset, setActivePreset] = useState(fromMap ? "" : "solar");
  const [inputSource, setInputSource] = useState<{
    linkedId: number | null; macro: boolean; account: string | null; epoch: number;
  } | null>(null);
  // Both the link and the method notice belong to the selecting session.
  const selectedSource = inputSource && inputSource.account === (user?.user_id ?? null) && inputSource.epoch === epoch
    ? inputSource : null;
  const variantOf = selectedSource?.linkedId ?? null;
  const [run, setRun] = useState<Run | null>(null);
  // A response can arrive after an edit. Compare against the submitted
  // inputs, including optional category, without a separate dirty flag.
  const changedFields = run ? INPUT_FIELDS.filter(key => form[key] !== run.inputs[key]) : [];
  const runRevision = useRef(0);
  const [busy, setBusy] = useState<null | "calculate" | "save">(null);
  const [submitProblem, setSubmitProblem] = useState<SubmitProblem | null>(null);
  const [printBlocked, setPrintBlocked] = useState(false);
  const [activeTab, setActiveTab] = useState<string>("project");
  const [searchParams, setSearchParams] = useSearchParams();
  // A second click before React re-renders the disabled button must not send a
  // second request: each confirmed save creates a new record.
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // A saved evaluation, opened from History: loaded by the id in the URL, as a
  // query keyed by account and session, and shown as the server stored it.
  // It is not recalculated, and a failure is said as a failure -- never a preset.
  const snapshots = searchParams.getAll("snapshot");
  const snapshotParam = snapshots[0];
  const snapshotId = snapshots.length === 1 && /^[1-9]\d*$/.test(snapshotParam)
    && Number.isSafeInteger(Number(snapshotParam)) ? Number(snapshotParam) : null;
  const snapshot = useQuery({
    queryKey: ["history", "detail", user?.user_id ?? "anonymous", epoch, snapshotId],
    queryFn: async ({ signal }) => {
      if (snapshotId == null) throw new Error("Invalid evaluation ID");
      const item = await historyApi.getById(snapshotId, { signal });
      if (item?.id !== snapshotId) throw new EvaluationIdMismatchError("Could not verify the saved evaluation ID.");
      return item;
    },
    enabled: phase === "ready" && user !== null && snapshotId != null,
    gcTime: 0,
    retry: false,
    refetchOnReconnect: q => q.state.status !== "error",
  });
  const closeSnapshot = () => setSearchParams({}, { replace: true });
  const applySnapshotInputs = (it: HistoryItem, linked = false) => {
    if (it.budget == null || it.co2_reduction == null || it.social_impact == null || it.duration_months == null) return;
    // Reuse a captured country. Legacy records can have only the region.
    const inputs = recordedItems(it.calculation_provenance?.inputs);
    if (repeatedNames(inputs).size) return;
    const category = inputs.find((x) => x.name.trim() === "category");
    setInputSource({
      linkedId: linked ? it.id : null, macro: isMacroV1(it.calculation_provenance),
      account: user?.user_id ?? null, epoch,
    });
    setForm({
      project_name: it.name ?? "",
      country: recordedCountry(it),
      ...(category && (typeof category.value === "string" || category.value === null) ? { category: category.value } : {}),
      budget_usd: it.budget,
      co2_reduction_tons_per_year: it.co2_reduction,
      social_impact_score: it.social_impact,
      project_duration_months: it.duration_months,
    });
    setActivePreset("");
  };

  const evalMut = useMutation({
    ...immediateCalculationOptions,
    mutationFn: (b: EvaluateRequest) => evaluateApi.evaluate(b),
  });
  const saveMut = useMutation({
    ...immediateSaveOptions,
    mutationFn: ({ payload, source }: { payload: EvaluateRequest; source?: number }) =>
      evaluateApi.save(payload, { variantOf: source }),
    // A save can finish after the user has opened History. A lost response
    // can also mean the row was committed. Re-read only this session's lists,
    // never replay the write or replace an open snapshot/comparison.
    onSettled: (_, error) => {
      const current = useAuth.getState();
      if (!user || current.phase !== "ready" || current.epoch !== epoch ||
          current.user?.user_id !== user.user_id) return;
      if (error instanceof OfflineSaveError ||
          (error instanceof ApiError && [401, 403, 422].includes(error.status))) return;
      // Invalidation alone can reuse an unfinished first read and keep
      // showing a pre-save empty page. Reset cancels it and reloads active lists.
      void qc.resetQueries({ queryKey: ["history", user.user_id, epoch] });
    },
  });
  const { data: ranking, status: rankingStatus, error: rankingError, mutate: requestRanking, reset: resetRanking } =
    useMutation({ ...immediateCalculationOptions, mutationFn: evaluateApi.ranking });
  const mcMut = useMutation({ ...immediateCalculationOptions, mutationFn: evaluateApi.monteCarlo });
  const explainMut = useMutation({ ...immediateCalculationOptions, mutationFn: evaluateApi.explain });
  // A scored result is one that carries a score. `evalMut.data` being `{}` —
  // a 200 with an empty body — used to pass the `!result` guard below, reach
  // `fmtNum(result.budget_usd)` with `undefined`, and take the whole page
  // down with "Cannot read properties of undefined (reading
  // 'toLocaleString')": a blank screen, measured (#236).
  //
  // The formatter is deliberately left strict rather than taught to print a
  // dash for `undefined`. A crash is loud; a dash where a score belongs is
  // the quiet kind of wrong this codebase keeps finding (#216). The fix is
  // to stop calling it with nothing, not to make nothing look printable.
  const rawResult: EvaluateResponse|undefined = run?.result;
  const result: EvaluateResponse|undefined =
    rawResult && isEsgScore(rawResult.total_score) ? rawResult : undefined;
  useEffect(() => {
    if (activeTab === "ranking" && run && result && rankingStatus === "idle") {
      requestRanking(run.inputs);
    }
  }, [activeTab, run, result, rankingStatus, requestRanking]);
  const rawExplain = explainMut.data;
  const explain = usableExplanation(rawExplain) ? rawExplain : undefined;
  const source = probabilitySource(result?.calculation_provenance, result?.model_identity);
  const { formula, identity } = source;
  // The hero also sits above saved records, whose source may differ from the live service.
  const showModelIntro = snapshotParam == null && (!result || !!identity);
  const modelText = calculationModelText(identity, formula ? "not_applicable" : undefined);
  const probabilityLabel = formula ? FORMULA_PROBABILITY_LABEL : identity ? SUCCESS_PROBABILITY_LABEL : UNRECORDED_PROBABILITY_LABEL;
  const probabilityNote = formula ? FORMULA_PROBABILITY_NOTE : identity ? SUCCESS_PROBABILITY_NOTE : UNRECORDED_PROBABILITY_NOTE;
  const estimateText = formula ? "formula-based estimate" : identity ? "experimental ML estimate" : "unverified probability source";
  const explanationMatch = compareModelPrediction({ model_identity: identity, success_probability: result?.success_probability }, explain);
  const rawProbability = result?.success_probability;
  const probability = isProbabilityPercent(rawProbability) ? rawProbability : undefined;
  const probabilityUnavailable = rawProbability == null
    ? "Success probability was not returned."
    : "Invalid probability. Expected a percentage from 0 to 100.";
  const risk = result?.risk_level;
  const riskClass = typeof risk === "string" && Object.hasOwn(riskTone, risk) ? riskTone[risk] : "";
  const riskLabel = riskClass ? risk + " risk" : "Risk not returned";
  const recommendations = Array.isArray(result?.recommendations)
    ? result.recommendations.filter(item => typeof item === "string")
    : [];
  // The hero's Models and Status are the service's own answer, not constants.
  // While the call is pending, or after the latest attempt fails, there is no
  // answer, so both read "unknown" rather than a healthy default (#236). The
  // query is shared with the header pill (useServiceHealth.ts).
  const service = useServiceSnapshot();
  const countryList = useMemo(() => countries ? Object.keys(countries).sort() : [], [countries]);
  const setField = <K extends keyof EvaluateRequest>(k: K, v: EvaluateRequest[K]) => {
    if (form[k] === v) return;
    setForm(current => ({ ...current, [k]: v }));
    setActivePreset("");
  };
  const applyPreset = (id:string) => { const p=PRESETS.find(x=>x.id===id); if(!p) return; setForm(p.body); setActivePreset(id); setInputSource(null); };
  const readyToCalculate = Boolean(form.country) && validProjectNumbers(form);
  const submit = async (mode: "calculate" | "save") => {
    if (inFlight.current || !readyToCalculate) return;
    inFlight.current = true;
    setBusy(mode);
    setSubmitProblem(null);
    const payload = { ...form, region: form.country };
    try {
      let save: SaveState = { kind: "none" };
      let answer: EvaluateResponse;
      if (mode === "save") {
        // Saving computes again on the server: what is shown is this call's
        // answer, the one that was stored -- not an earlier calculation.
        const saved = await saveMut.mutateAsync({ payload, source: variantOf ?? undefined });
        answer = saved;
        save = { kind: "saved", id: saved.evaluation_id };
      } else {
        answer = await evalMut.mutateAsync(payload);
      }
      if (!mounted.current) return;
      const hasScore = isEsgScore(answer?.total_score);
      if (!hasScore && save.kind === "none") {
        setSubmitProblem(result ? MISSING_TOTAL_SCORE + " Showing the previous assessment." : MISSING_TOTAL_SCORE);
        return;
      }
      // A late simulation from the previous evaluation must not populate this one.
      mcMut.reset();
      setPrintBlocked(false);
      setRun({ revision: ++runRevision.current, inputs: payload, result: answer, save });
      if (save.kind === "saved" && !hasScore) {
        setSubmitProblem(MISSING_TOTAL_SCORE + " Open the saved evaluation from History.");
      }
      explainMut.reset();
      resetRanking();
      if (hasScore && isProbabilityPercent(answer.success_probability)
          && probabilitySource(answer.calculation_provenance, answer.model_identity).identity) {
        explainMut.mutate(payload);
      }
    } catch (e: unknown) {
      if (isSessionEnded(e) || !mounted.current) return;
      if (mode === "save") {
        // Nothing on screen may look saved: the previous result was for other
        // inputs, and an id is shown only from a confirmed answer.
        setRun(null);
        setSubmitProblem(saveFailure(e));
      } else {
        const message = e instanceof UnexpectedSaveError || e instanceof OfflineCalculationError ? e.message
          : e instanceof ReadTimeoutError ? "Calculation timed out. Select Calculate to try again."
          : e instanceof ApiError && e.status === 422 ? "Check the project inputs and calculate again."
          : "Calculation not confirmed. Please try again.";
        setSubmitProblem(result ? message + " Showing the previous assessment." : message);
      }
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(null);
    }
  };

  const printSummary = () => {
    // The inputs this result was computed from, not whatever the form holds now.
    if (!run || !result || inFlight.current) return;
    const { inputs, save } = run;
    const record = save.kind === "saved" ? `Saved evaluation #${save.id}` : "Unsaved calculation";
    const guidance = save.kind === "saved"
      ? "For the full report, open this number in History and select Download saved PDF."
      : "This calculation has no entry in History. Calculate and save runs a new calculation.";
    const escapeHtml = (s: string | number | undefined | null): string => {
      const str = String(s ?? "");
      return str
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#x27;");
    };
    const w = window.open("", "_blank", "width=900,height=1200");
    setPrintBlocked(!w);
    if (!w) return;
    w.opener = null;
    const provenance = result.calculation_provenance;
    const breakdown = projectPoints(result);
    const references = projectReferences(provenance);
    const sourceSummary = references && (references.rows.size || references.notes.length)
      ? `<section style="break-inside:avoid"><h3>Benchmark sources</h3>
         <table>${Array.from(references.rows.values(), row =>
           `<tr><td class="k">${escapeHtml(row.label)}<br>${escapeHtml(row.reading)}</td>
            <td>${escapeHtml(row.origin)}<br>${escapeHtml(row.reference)}</td></tr>`).join("")}</table>
         ${references.notes.map(note => `<p>${escapeHtml(note)}</p>`).join("")}</section>` : "";
    const macroRows = provenance && isMacroV1(provenance)
      ? ["Submitted macro inputs", "Applied macro values"].map((label, index) => {
        const entries = printedMacroEntries(provenance, index === 1).map(escapeHtml).join("<br>");
        return `<tr><td class="k">${label}</td><td>${entries}</td></tr>`;
      }).join("")
      : "";
    const rows = recommendations.map(r=>`<li>${escapeHtml(r)}</li>`).join("");
    const estimate = formula ? "formula estimate" : identity ? "model estimate" : "estimate, source unverified";
    const printedProbability = probability === undefined ? probabilityUnavailable
      : `${recordedProbability(probability, 1)} success probability (unvalidated ${estimate})`;
    w.document.write(`<!doctype html><html lang="en"><head><title>${escapeHtml(record)} · ${escapeHtml(inputs.project_name)}</title>
      <style>body{font:14px/1.5 -apple-system,sans-serif;padding:32px;color:#111;max-width:760px;margin:auto;overflow-wrap:anywhere}
      .record{margin:16px 0;padding:12px 16px;border-left:3px solid #0a8a5e;break-inside:avoid}
      .record strong{display:block;font-size:16px} tr,li{break-inside:avoid}
      h1{font-size:28px;margin:0 0 6px}.muted{color:#666;font-size:12px;letter-spacing:.18em;text-transform:uppercase}
      .score{font:600 64px/1 ui-monospace,monospace;color:#0a8a5e;margin:24px 0 4px}
      table{width:100%;border-collapse:collapse;margin:18px 0}td{padding:10px 0;border-bottom:1px solid #eee}
      .k{color:#666;width:40%}.badge{display:inline-block;padding:4px 10px;border-radius:999px;background:#e8f7ef;color:#0a8a5e;font-size:11px;letter-spacing:.18em;text-transform:uppercase}
      /* Keep adjacent digits together in the PDF text layer (e.g. project ID 111). */
      @media print{body{padding:0;font-size:11pt}h1{font-kerning:none}td{padding:6px 0}}
      </style></head><body>
      <div class="muted">SORA.Earth · ESG evaluation summary</div>
      <h1>${escapeHtml(inputs.project_name)}</h1>
      <div class="record"><strong>${escapeHtml(record)}</strong>${escapeHtml(guidance)}</div>
      <span class="badge">${escapeHtml(riskLabel)}</span>
      <div class="score">${escapeHtml(recordedScore(result?.total_score))}</div>
      <div class="muted">/ 100 · ESG Score · ${escapeHtml(printedProbability)}</div>
      <table>
        <tr><td class="k">Country</td><td>${escapeHtml(inputs.country)}</td></tr>
        <tr><td class="k">Benchmark country</td><td>${escapeHtml(recordedText(provenance?.location?.benchmark_country))}</td></tr>
        <tr><td class="k">ESG weights</td><td>${escapeHtml(recordedWeights(provenance?.methodology?.weights))}</td></tr>
        <tr><td class="k">Methodology</td><td>${escapeHtml(recordedText(provenance?.methodology?.id))}</td></tr>
        ${inputs.category ? `<tr><td class="k">Category</td><td>${escapeHtml(inputs.category)}</td></tr>` : ""}
        <tr><td class="k">Budget (USD)</td><td>${escapeHtml(formatProjectInput(inputs.budget_usd))}</td></tr>
        <tr><td class="k">CO₂ Reduction</td><td>${escapeHtml(inputs.co2_reduction_tons_per_year)} t/yr</td></tr>
        <tr><td class="k">Social Impact</td><td>${escapeHtml(inputs.social_impact_score)} / 10</td></tr>
        <tr><td class="k">Duration</td><td>${escapeHtml(inputs.project_duration_months)} months</td></tr>
        ${macroRows}
        <tr><td class="k">Environment</td><td>${escapeHtml(recordedScore(result.environment_score))}</td></tr>
        <tr><td class="k">Social</td><td>${escapeHtml(recordedScore(result.social_score))}</td></tr>
        <tr><td class="k">Economic</td><td>${escapeHtml(recordedScore(result.economic_score))}</td></tr>
      </table>
      ${breakdown ? `<h3>Approximate points after duration adjustment ×${breakdown.factor}</h3>
        <p>${breakdown.items.map(i => i.name + " " + i.points).join(" · ")}. ${economicLimit}</p>` : ""}
      <h3>Recommendations</h3><ul>${rows}</ul>
      ${sourceSummary}
      <footer style="margin-top:26px;font-size:12px;color:#444;break-inside:avoid">
        <div>Generated ${escapeHtml(new Date().toISOString())} · Formula score + ${estimateText} · Model used for probability: ${escapeHtml(modelText)}.</div>
        <p>${escapeHtml(probabilityNote)}</p>
      </footer>
      </body></html>`);
    w.document.close();
    setTimeout(() => { if (!w.closed) w.print(); }, 300);
  };

  return (
    <div className="ev">
      <section className="ev-hero">
        <div>
          <div className="eyebrow" style={{display:"inline-flex",alignItems:"center",gap:10,color:"var(--planet)",marginBottom:18}}>
            <span style={{width:6,height:6,borderRadius:"50%",background:"var(--planet)",boxShadow:"0 0 0 4px rgba(47,224,166,.18)"}}/>
            {showModelIntro ? "Formula score · Experimental ML estimate" : "ESG score · Calculation details"}
          </div>
          <h1 className="display" style={{fontSize:"clamp(36px,5vw,66px)",lineHeight:.98,margin:"0 0 20px"}}>
            Evaluate an <em style={{fontStyle:"italic",color:"var(--planet)"}}>ESG</em> project<br/>from the figures you enter.
          </h1>
          <p style={{color:"var(--muted)",maxWidth:"54ch"}}>
            A fixed formula scores environment, social and economic factors against country benchmarks.{" "}
            {showModelIntro
              ? "An experimental ML estimate with SHAP explanations sits beside it; it was learned from an administrative proxy, not verified outcomes."
              : "Check the source of each probability in its calculation details. These estimates are unvalidated."}
          </p>
        </div>
        <div className="ev-hero-meta">
          <Row k="Unit"   v={<><span style={{color:"var(--planet)"}}>◆</span> {showModelIntro ? "Formula score + experimental ML estimate" : "ESG score out of 100"}</>}/>
          <Row k="Models" v={service.models}/>
          <Row k="Status" v={<HealthPill status={service.status}/>}/>
        </div>
      </section>

      {snapshotParam != null && (
        <SnapshotCard key={`${user?.user_id}:${epoch}:${snapshotId}`}
          query={snapshot}
          invalid={snapshotId == null}
          onClose={closeSnapshot}
          onUseInputs={(it) => applySnapshotInputs(it)}
          onCreateVariant={(it) => { applySnapshotInputs(it, true); closeSnapshot(); }}
        />
      )}

      <div className="ev-grid">
        <aside className="card">
          <div className="card-head"><h3>Project parameters</h3></div>
          <div className="card-body">
            {variantOf !== null && <section aria-label="Variant source" className="ev-save-note">
              <p>New variant of evaluation #{variantOf}. This uses the current calculation settings; the original stays unchanged.</p>
              <p>Category: {form.category === undefined ? "not recorded; the current default applies" : form.category ?? "not recorded"}</p>
              {!form.country && <p>Country was not recorded. Choose a country before calculating.</p>}
              <button type="button" className="ev-tab"
                onClick={() => setInputSource(selectedSource ? { ...selectedSource, linkedId: null } : null)}>
                Save independently
              </button>
            </section>}
            {selectedSource?.macro && (
              <p role="note" aria-label="Calculation method change" className="ev-draft-changes">
                The form uses the project formula and omits the original macro indicators. The two scores are not directly comparable.
              </p>
            )}
            {countryError && <div role="alert" className="ev-draft-changes">
              {catalogueError instanceof ReadTimeoutError ? "The country list timed out." : "Could not load countries."}{" "}
              <button type="button" className="ev-retry" onClick={() => void reloadCountries()}>Retry countries</button>
            </div>}
            {draft.country === undefined && !countryError && <p className="ev-draft-changes" role="note">
              {picked ? "Country selected on the map. Other fields start with example values. Check them before calculating."
                : countries ? "The map selection does not match a single supported country. Choose one below."
                : countriesPaused ? "Reconnect to check the selected country." : "Waiting for the list of supported countries."}
            </p>}
            <div className="ev-presets" role="group" aria-label="Project examples">
              {PRESETS.map(p => <button key={p.id} aria-pressed={activePreset === p.id} className={activePreset===p.id?"active":""} onClick={()=>applyPreset(p.id)}>{p.label}</button>)}
            </div>
            <Field label="Project name" id="ev-project-name">
              <input id="ev-project-name" value={form.project_name} onChange={e=>setField("project_name", e.target.value)}/>
            </Field>
            <Field label="Category" id="ev-category">
              <input id="ev-category" value={form.category ?? ""} onChange={e=>setField("category", e.target.value || null)}/>
            </Field>
            <Field label="Country" id="ev-country">
              <Combobox
                id="ev-country"
                labelledBy="ev-country-label"
                value={form.country}
                onChange={v => setField("country", v)}
                options={countryList}
                placeholder="Select country"
              />
            </Field>
            <ProjectNumberFields form={form} onChange={setField} prefix="ev" className="ev-field" />
            {!form.country && <p className="ev-save-note">Select a country to calculate.</p>}
            <div className="ev-actions">
              <button className="ev-btn" onClick={() => void submit("calculate")} disabled={busy !== null || !readyToCalculate}>
                {busy === "calculate" ? "Calculating…" : "Calculate"}
              </button>
              {canSave === "allowed" && (
                <button className="ev-btn ev-btn-save" onClick={(event) => { if (event.detail <= 1) void submit("save"); }} disabled={busy !== null || !readyToCalculate}>
                  {busy === "save" ? "Saving…" : "Calculate and save"}
                </button>
              )}
            </div>
            {canSave === "anonymous" && (
              <p className="ev-save-note"><Link to="/login?next=%2Fevaluate">Sign in</Link> to save evaluations. Calculating saves nothing.</p>
            )}
            {canSave === "forbidden" && (
              <p className="ev-save-note">Saving is not available for the {user?.role} role. Calculating saves nothing.</p>
            )}
            {submitProblem && <p className="ev-save-problem" role="alert">
              {typeof submitProblem === "string" ? submitProblem : submitProblem.unconfirmed}
            </p>}
            {submitProblem && typeof submitProblem !== "string" && <SaveRecovery />}
            {run?.save.kind === "none" && !busy && !submitProblem && (
              <p key={run.revision} className="ev-save-note" role="status" aria-label="Calculation status">
                {changedFields.length > 0 && "Earlier inputs · "}Calculated without saving.
              </p>
            )}
            {run?.save.kind === "saved" && busy !== "save" && (
              <p className="ev-save-ok" role="status">
                {changedFields.length > 0 && "Earlier inputs · "}Saved as evaluation #{run.save.id}. <Link to={"/evaluate?snapshot=" + run.save.id}>Open saved evaluation</Link>
                {" · "}<Link to="/history">View history</Link>
              </p>
            )}
          </div>
        </aside>

        <section className="card ev-result">
          {busy !== null && !result ? <Skeleton/> : !run || !result ? <Empty/> : (
            <>
              {changedFields.length > 0 && (
                <p className="ev-draft-changes" role="status" aria-label="Draft changes">
                  Results, analysis and print summary use the last calculation.{" "}
                  Calculate again to apply changes to {changedFields.map(key => INPUT_LABELS[key]).join(", ")}.
                </p>
              )}
              <div className="ev-tabs" role="group" aria-label="Evaluation views">
                <button aria-pressed={activeTab === "project"} className={"ev-tab" + (activeTab==="project" ? " active" : "")} onClick={()=>setActiveTab("project")}>Project</button>
                <button aria-pressed={activeTab === "ranking"} className={"ev-tab" + (activeTab==="ranking" ? " active" : "")} onClick={()=>setActiveTab("ranking")}>Country Ranking</button>
                <button aria-pressed={activeTab === "mc"} className={"ev-tab" + (activeTab==="mc" ? " active" : "")} onClick={()=>setActiveTab("mc")}>Monte Carlo</button>
                <button aria-pressed={activeTab === "whatif"} className={"ev-tab" + (activeTab==="whatif" ? " active" : "")} onClick={()=>setActiveTab("whatif")}>What-If</button>
              </div>
              {activeTab === "mc" ? (
                <MonteCarlo
                  data={mcMut.data}
                  expectedRuns={mcMut.variables?.n}
                  loading={mcMut.isPending}
                  failure={mcMut.isError ? simulationFailure(mcMut.error, mcMut.variables?.n) : undefined}
                  onRun={(n)=>mcMut.mutate({ ...run.inputs, n })}
                />
              ) : activeTab === "whatif" ? (
                <>
                  <WhatIf key={run.revision} form={run.inputs} lastRun={{ ...run.inputs, total_score: result.total_score }}/>
                  {probability === undefined ? (
                    <p className="muted">Tree vote is unavailable without a valid success probability.</p>
                  ) : formula || identity ? (
                    <UncertaintyCard payload={run.inputs} revision={run.revision}
                      evaluation={{ model_identity: formula ? "formula:macro" : identity, success_probability: result.success_probability }}/>
                  ) : <p className="muted">Tree vote is unavailable because the probability source is unverified.</p>}
                </>
              ) : activeTab === "ranking" ? (
                rankingStatus === "success" && !countryList.length ? (
                  <p className="cr-empty" role="status">
                    {countryError ? "Verify the country list before using the ranking. Select Retry countries in Project parameters."
                      : countriesPaused ? "Reconnect to verify which countries the ranking covers."
                      : "Checking the countries in this ranking…"}
                  </p>
                ) : <CountryRanking
                  data={ranking}
                  supportedCountries={countryList}
                  status={rankingStatus === "idle" ? "pending" : rankingStatus}
                  timedOut={rankingError instanceof ReadTimeoutError}
                  onRetry={() => requestRanking(run.inputs)}
                  currentCountry={run.inputs.country}
                  onPickCountry={(c)=>setField("country", c)}
                />
              ) : (<>
              <div className="ev-result-head">
                <div className="ev-meta mono">
                  <span>{String(run?.inputs.country ?? "").toUpperCase()}</span><span className="sep">·</span>
                  <span>{run?.inputs.project_duration_months} MO</span><span className="sep">·</span>
                  <span>{fmtMoney(run.inputs.budget_usd)}</span>
                </div>
                <span className={"ev-badge "+riskClass}>{riskLabel}</span>
              </div>
              <div className="card-body">
                <h2 className="display" style={{fontSize:24,margin:"0 0 4px"}}>{run?.inputs.project_name}</h2>
                <p style={{color:"var(--muted)",fontSize:13,marginBottom:22}}>Weighted index across environment, social and economic axes{typeof result.region === "string" && result.region && ` · region ${result.region}`}</p>
                <div className="ev-score-row">
                  <div>
                    <div className="ev-score tabular">{recordedScore(result.total_score, 0)}</div>
                    <div className="ev-score-sub">/ 100 · ESG SCORE</div>
                  </div>
                  <div className="ev-prob" title={probability === undefined ? probabilityUnavailable : probabilityNote}>
                    <div className="big tabular">{recordedProbability(probability, 0)}</div>
                    <div className="lbl">{probabilityLabel}</div>
                    <div className="ev-prob-note muted">{probability === undefined ? probabilityUnavailable : probabilityNote}</div>
                  </div>
                  <button className="ev-pdf" onClick={printSummary} disabled={busy !== null}>
                    <span className="dot"/>Print summary
                  </button>
                </div>
                {printBlocked && (
                  <p role="alert" style={{ fontSize: 13, color: "var(--muted)" }}>
                    The browser blocked the print preview. Allow pop-ups and try again.
                  </p>
                )}
                <p className="muted" aria-label="Calculation model">Model used for probability: {modelText}. {identity && CALCULATION_MODEL_NOTE}</p>
                <div className="ev-bars">
                  <Bar kind="env" k="Environment" v={result.environment_score}/>
                  <Bar kind="soc" k="Social"      v={result.social_score}/>
                  <Bar kind="eco" k="Economic"    v={result.economic_score}/>
                </div>
                {result.calculation_provenance?.methodology?.id === "sora-esg-project-v1" &&
                  <p className="ev-method">The project index uses economic factors as its third component. The total includes a duration adjustment and uses unrounded components. A larger budget can raise the economic score without increasing CO₂ savings.</p>}
                <ProjectPoints row={result} />
                {result.calculation_provenance && (
                  <CalculationProvenancePanel provenance={result.calculation_provenance} source={source} stored={run.save.kind === "saved"} />
                )}
                {recommendations.length > 0 && (
                  <div className="ev-recs">
                    <div className="eyebrow" style={{marginBottom:10}}>Recommendations</div>
                    <ul>{recommendations.map((r,i)=><li key={i}>{r}</li>)}</ul>
                  </div>
                )}
              </div>
            </>)}
            </>
          )}
        </section>

          {result && run && (
            <section className="card ev-shap" aria-labelledby="ev-shap-title">
              <div className="card-head">
                <h3 id="ev-shap-title">SHAP · Feature contributions</h3>
                {identity && probability !== undefined && <span className="eyebrow">RandomForest</span>}
              </div>
              <div className="card-body">
                {probability === undefined ? (
                  <p className="muted">SHAP is unavailable without a valid success probability.</p>
                ) : formula ? (
                  <p className="muted">SHAP is unavailable for formula-based probability.</p>
                ) : !identity ? (
                  <p className="muted">SHAP is unavailable because the probability source is unverified.</p>
                ) : explainMut.isPending || explainMut.isIdle ? (
                  <p className="muted" role="status">Loading SHAP explanation…</p>
                ) : explanationMatch === "model_mismatch" || explanationMatch === "prediction_mismatch" ? (
                  <p className="muted" role="alert">
                    {explanationMatch === "model_mismatch" ? "SHAP used a different model from this evaluation." : "The SHAP prediction differs from this evaluation."} Run a new evaluation to see its explanation.
                  </p>
                ) : explain ? (
                  <>
                    <p className="muted">{explanationMatch === "match"
                      ? "Model used for this explanation: " + calculationModelText(explain.model_identity)
                      : "Model match to this evaluation could not be verified."}</p>
                    <ShapWaterfall data={explain}/>
                  </>
                ) : (
                  <>
                    <p className="muted" role="alert">
                      {explainMut.error instanceof ReadTimeoutError
                        ? "SHAP explanation timed out. Retry uses the last calculation."
                        : explainMut.isError ? "SHAP explanation is unavailable." : "No usable SHAP contributions were returned."}
                    </p>
                    <button type="button" className="ev-retry" onClick={() => explainMut.mutate(run.inputs)}>
                      Retry SHAP explanation
                    </button>
                  </>
                )}
              </div>
            </section>
          )}
      </div>
    </div>
  );
}

/** What a failed snapshot load says. Each is a failure, never a preset or an empty success. */
function snapshotFailure(e: unknown): string {
  const status = e instanceof ApiError ? e.status : null;
  if (status === 401) return "Sign in to open this evaluation.";
  if (status === 403) return "Saved evaluations are not available for your role.";
  if (status === 404) return "Evaluation not found or not available.";
  if (e instanceof EvaluationIdMismatchError || e instanceof IncompleteHistoryError || e instanceof ReadTimeoutError) return e.message;
  return "Could not load the evaluation. Try again later.";
}

/**
 * A saved evaluation as the server stored it. Read-only: opening it does not
 * recalculate anything, and a missing column is shown as missing.
 */
function SnapshotCard({ query, invalid, onClose, onUseInputs, onCreateVariant }: {
  query: { data?: HistoryItem; error: unknown; refetch: (options?: { cancelRefetch: boolean }) => Promise<unknown>; fetchStatus: string };
  invalid: boolean;
  onClose: () => void;
  onUseInputs: (it: HistoryItem) => void;
  onCreateVariant: (it: HistoryItem) => void;
}) {
  const actor = useAuth((s) => s.user);
  const { download, pending: pdfPending, cancel, cancelled, error: pdfError } = usePdfDownload();
  const it = query.data;
  const originalId = it ? linkedOriginalId(it) : null;
  const { formula, identity } = probabilitySource(it?.calculation_provenance);
  const probabilityLabel = formula
    ? FORMULA_PROBABILITY_LABEL
    : identity
      ? SUCCESS_PROBABILITY_LABEL
      : UNRECORDED_PROBABILITY_LABEL;
  const complete = !!it && it.budget != null && it.co2_reduction != null && it.social_impact != null && it.duration_months != null;
  const ambiguous = repeatedNames(it?.calculation_provenance?.inputs).size > 0;
  let body: React.ReactNode;
  if (invalid) body = <p role="alert" className="ev-snapshot-error">Evaluation not found or not available.</p>;
  else if (!actor) body = (
    <p role="alert" className="ev-snapshot-error">
      <Link to="/login?next=%2Fhistory" replace>Sign in</Link> to open this evaluation.
    </p>
  );
  else if (query.fetchStatus === "paused") body = (
    <p className="ev-snapshot-loading" role="status">Offline. The saved evaluation will load when you reconnect.</p>
  );
  else if (query.error) body = (
    <>
      <p role="alert" className="ev-snapshot-error">{snapshotFailure(query.error)}</p>
      {canRetryHistoryRead(query.error) && (
        <button type="button" className="ev-tab" disabled={query.fetchStatus === "fetching"}
          onClick={() => void query.refetch({ cancelRefetch: false })}>Retry saved evaluation</button>
      )}
    </>
  );
  else if (!it) body = <p className="ev-snapshot-loading">Loading the saved evaluation…</p>;
  else body = (
    <>
      <h2 className="display" style={{fontSize:22,margin:"0 0 8px"}}>{it.name ?? "Unnamed evaluation"}</h2>
      <div className="ev-snapshot-grid">
        <Row k="ESG score" v={recordedScore(it.total_score)}/>
        <Row k="Environment" v={recordedScore(it.environment_score)}/>
        <Row k="Social" v={recordedScore(it.social_score)}/>
        <Row k="Economic" v={recordedScore(it.economic_score)}/>
        <Row k={probabilityLabel} v={recordedProbability(it.success_probability, 1)}/>
        <Row k="Risk" v={it.risk_level ?? "—"}/>
        <Row k="Region" v={it.region ?? "—"}/>
        <Row k="Budget (USD)" v={it.budget != null ? fmtMoney(it.budget) : "—"}/>
        <Row k="CO₂ reduction (t/yr)" v={formatProjectInput(it.co2_reduction)}/>
        <Row k="Social impact" v={formatProjectInput(it.social_impact)}/>
        <Row k="Duration (months)" v={it.duration_months ?? "—"}/>
        <Row k="Saved" v={formatSavedAt(it)}/>
      </div>
      <ProjectPoints row={it} />
      {it.risk_advice_conflict === true && (
        <p role="alert" className="ev-snapshot-error">
          Stored risk and recommendation disagree. Review this assessment before using it.
        </p>
      )}
      <p className="ev-save-note">
        As stored when it was saved; not recalculated. A new calculation uses the current settings.
        {!recordedCountry(it) && " Country was not recorded; choose one for the new calculation."}
      </p>
      {it.variant_of_evaluation_id != null && <p className="ev-save-note">
        Variant of evaluation #{it.variant_of_evaluation_id}. {originalId !== null
          ? <Link to={`/evaluate?snapshot=${originalId}`}>Open original evaluation</Link>
          : "Original link is unavailable. The historical source id is retained."}
      </p>}
      {originalId !== null && (
        <p className="ev-save-note"><Link to={"/compare/saved/" + it.id}>Compare with original</Link></p>
      )}
      <CalculationProvenancePanel provenance={it.calculation_provenance} />
      <button type="button" className="ev-btn" disabled={pdfPending}
        onClick={() => void download(signal => reportApi.savedPdf(it.id, { signal }), "SORA_Evaluation_" + it.id + ".pdf")}>
        {pdfPending ? "Preparing report…" : "Download saved PDF"}
      </button>
      {pdfPending && <button type="button" className="ev-retry ev-cancel" onClick={cancel}>Cancel download</button>}
      {cancelled && <p role="status">PDF download cancelled.</p>}
      {pdfError && <p role="alert">{pdfError}</p>}
      {complete && !ambiguous && isMacroV1(it.calculation_provenance) && (
        <p className="ev-save-note">
          Only project fields can be reused. This assessment used macro indicators. Reusing these inputs changes the scoring method.
        </p>
      )}
      {ambiguous && <p className="ev-save-note">Repeated inputs prevent reuse. Start a new calculation with verified inputs.</p>}
      {saveAccess(actor) === "allowed" && (actor?.role === "specialist" || it.owner_user_id === actor?.user_id) && (
        <button type="button" className="ev-btn" disabled={!complete || ambiguous} onClick={() => onCreateVariant(it)}>Create linked variant</button>
      )}
      <button type="button" className="ev-btn" disabled={!complete || ambiguous} onClick={() => onUseInputs(it)}>
        {complete ? "Use these inputs in the form" : "Inputs incomplete: cannot reuse"}
      </button>
    </>
  );
  return (
    <section className="card ev-snapshot" aria-label="Saved evaluation" style={{marginBottom:22}}>
      <div className="card-head">
        <h3>Saved evaluation{!invalid && !query.error && it ? " #" + it.id : ""}</h3>
        <button type="button" className="ev-tab" onClick={onClose}>Close</button>
      </div>
      <div className="card-body">{body}</div>
    </section>
  );
}

function recordedCountry(it: HistoryItem) {
  const country = it.calculation_provenance?.location?.country;
  return typeof country === "string" ? country.trim() : "";
}

// Older snapshots may contain only part of the current provenance schema.
function recordedItems(items?: ProvenanceValue[] | null): ProvenanceValue[] {
  return Array.isArray(items) ? items.filter(item => typeof item?.name === "string" && item.name.trim()) : [];
}

function recordedText(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : "Not recorded";
}

function recordedWeights(weights: Record<string, number> | null | undefined) {
  if (weights == null) return "Not recorded";
  if (typeof weights !== "object" || Array.isArray(weights)) return "Invalid weights";
  if (Object.keys(weights).length === 0) return "Not recorded";
  const display = (value: unknown) => {
    if (value == null) return "Not recorded";
    return Number.isFinite(value) ? String(value) : "Invalid weight";
  };
  return ["Environment", "Social", "Economic"]
    .map(label => label + " " + display(weights[label.toLowerCase()])).join(" · ");
}

function provenanceValue(value: unknown) {
  if (value === null || value === undefined || value === "") return "Not recorded";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

const MACRO_INPUTS = new Set([
  "co2_per_capita", "renewable_share", "gdp_per_capita", "forest_area", "industrial_share",
  "energy_intensity", "political_stability", "rule_of_law",
]);

function isMacroV1(snapshot?: CalculationProvenance | null) {
  return snapshot?.schema_version === 1 && snapshot.methodology?.id === "sora-esg-macro-v1"
    && snapshot.methodology.calculation_kind === "macro_formula";
}

function submittedValue(item: ProvenanceValue, snapshot: CalculationProvenance) {
  // A nonempty string and a number can produce different effective values in macro v1.
  return isMacroV1(snapshot) && MACRO_INPUTS.has(item.name.trim())
    && typeof item.value === "string" && item.value.trim()
    ? JSON.stringify(item.value) : provenanceValue(item.value);
}

function printedMacroEntries(snapshot: CalculationProvenance, applied: boolean) {
  const items = recordedItems(applied ? snapshot.calculation_values : snapshot.inputs)
    .filter(item => MACRO_INPUTS.has(item.name.trim()));
  const repeated = repeatedNames(items);
  const lines = items.map(item => {
    const value = applied ? provenanceValue(item.value) : submittedValue(item, snapshot);
    const unit = typeof item.unit === "string" && item.unit ? " " + item.unit : "";
    const source = applied ? "; " + recordedText(item.source) : "";
    return item.name.trim() + ": " + value + unit + source;
  });
  if (repeated.size) lines.unshift("Repeated entries for " + [...repeated].sort().join(", ") + ". Check all entries.");
  return lines.length ? lines : ["Not recorded"];
}

function CalculationProvenancePanel({ provenance, source = probabilitySource(provenance), stored = true }: {
  provenance: HistoryItem["calculation_provenance"];
  source?: ProbabilitySource;
  stored?: boolean;
}) {
  if (!provenance) return (
    <section className="ev-provenance" aria-label="Calculation provenance">
      <h4>Calculation provenance</h4>
      <p>Not recorded for this legacy evaluation. Current models and reference data were not used to reconstruct it.</p>
    </section>
  );
  const { formula, identity } = source;
  const model = calculationModelText(identity, formula ? "not_applicable" : undefined);
  const references = projectReferences(provenance);
  const inputs = recordedItems(provenance.inputs);
  const values = recordedItems(provenance.calculation_values);
  const inputsRecorded = Array.isArray(provenance.inputs) && inputs.length === provenance.inputs.length;
  const repeatedInputs = repeatedNames(inputs);
  const repeatedValues = repeatedNames(values);
  const submittedInputs = new Map(inputs
    .filter(item => !repeatedInputs.has(item.name.trim()))
    .map(item => [item.name.trim(), item]));
  return (
    <section className="ev-provenance" aria-label="Calculation provenance">
      <h4>Calculation provenance</h4>
      <dl>
        <div><dt>Methodology</dt><dd>{recordedText(provenance.methodology?.id)}</dd></div>
        <div><dt>ESG weights</dt><dd>{recordedWeights(provenance.methodology?.weights)}</dd></div>
        <div><dt>Snapshot schema</dt><dd>{provenanceValue(provenance.schema_version)}</dd></div>
        <div><dt>Country</dt><dd>{provenanceValue(provenance.location?.country)}</dd></div>
        <div><dt>Benchmark country</dt><dd>{recordedText(provenance.location?.benchmark_country)}</dd></div>
        <div><dt>Region</dt><dd>{provenanceValue(provenance.location?.region)}</dd></div>
        <div><dt>Model used for probability</dt><dd>{model}</dd></div>
      </dl>
      <p>{identity ? CALCULATION_MODEL_NOTE : "A model identity does not validate predictive accuracy."}</p>
      <h5>{stored ? "Stored inputs" : "Submitted inputs"}</h5>
      {repeatedInputs.size > 0 && <p role="alert">Repeated input names. Check all entries for {[...repeatedInputs].sort().join(", ")}.</p>}
      {inputs.length === 0 && <p>Not recorded</p>}
      <ul>
        {inputs.map((item, index) => <li key={`${item.name}:${index}`}>
          <strong>{item.name}</strong>: {submittedValue(item, provenance)}{item.unit ? ` ${item.unit}` : ""}
        </li>)}
      </ul>
      <h5>Values used in the calculation</h5>
      {references?.notes.map(note => <p key={note} className="ev-reference-note">{note}</p>)}
      {repeatedValues.size > 0 && <p role="alert">Repeated calculation names. Check all entries for {[...repeatedValues].sort().join(", ")}.</p>}
      {values.length === 0 && <p>Not recorded</p>}
      <ul>
        {values.map((item, index) => {
          const submitted = submittedInputs.get(item.name.trim());
          const series = typeof item.series === "string" ? item.series.trim() : "";
          const reference = references?.rows.get(item);
          const archivedBonus = references && item.name.trim() === "regional_factors"
            && item.source === "SORA.Earth methodology" && item.value != null
            && typeof item.value === "object" && Object.hasOwn(item.value, "renewable_bonus");
          let defaultReason;
          if (item.source === "SORA.Earth methodology default") {
            if (repeatedInputs.has(item.name.trim())) {
              defaultReason = "multiple submitted entries";
            } else if (!submitted) {
              defaultReason = inputsRecorded ? "input omitted" : "submitted inputs not recorded";
            } else if (submitted.value === undefined) {
              defaultReason = "submitted value not recorded";
            } else if (submitted.value === null || submitted.value === "") {
              defaultReason = "input empty";
            } else {
              defaultReason = `submitted: ${submittedValue(submitted, provenance)}${submitted.unit ? ` ${submitted.unit}` : ""}`;
            }
          }
          const multiplier = references && !repeatedValues.has(item.name.trim()) && recordedMultiplier(item);
          const raw = <>
            <strong>{item.name}</strong>: {provenanceValue(item.value)}{item.unit ? ` ${item.unit}` : ""}
            {`; ${item.source ?? "source unknown"}; ${item.period ?? "period unknown"}`}
            {!multiplier && archivedBonus && <span> Archived renewable_bonus did not enter the project score.</span>}
            {series && `; Series ${series}`}
            {item.retrieved_at && `; Retrieved ${item.retrieved_at}`}
            {defaultReason && `; Default applied (${defaultReason})`}
          </>;
          if (multiplier) return <li className="ev-reference" key={item.name}>
            <div className="ev-reference-heading"><strong>{multiplier.label}</strong><b>{multiplier.reading}</b></div>
            {archivedBonus && <span>Archived renewable_bonus did not enter the project score.</span>}
            <details><summary>Recorded formula values</summary>{raw}</details>
          </li>;
          if (!reference || defaultReason || repeatedValues.has(item.name.trim())) {
            return <li key={`${item.name}:${index}`}>{raw}</li>;
          }
          return <li className="ev-reference" key={`${item.name}:${index}`}>
            <div className="ev-reference-heading"><strong>{reference.label}</strong><b>{reference.reading}</b></div>
            <div>{reference.origin}</div>
            <details><summary>{reference.reference}</summary>{raw}</details>
          </li>;
        })}
      </ul>
      {provenance.response_context && <p>Additional response context was not used in the score.</p>}
      {!stored && <p>Calculate and save runs a new calculation and records its values.</p>}
    </section>
  );
}

function Skeleton(){
  return (<div className="ev-skeleton">
    <div className="sk sm"/><div className="sk lg"/><div className="sk md"/>
    <div className="sk bar"/><div className="sk bar" style={{width:"70%"}}/><div className="sk bar" style={{width:"55%"}}/>
    <div className="sk sm"/><div className="sk md"/>
  </div>);
}
function Row({k,v}:{k:string;v:React.ReactNode}) {
  return <div className="ev-hero-row"><div className="k mono">{k}</div><div className="v">{v}</div></div>;
}
// `id` is the control's id: the label points at it, so a screen reader and
// getByLabelText both find the field by its visible caption. The label's own
// id (`${id}-label`) is for a control that is named by aria-labelledby.
function Field({label,id,children}:{label:string;id:string;children:React.ReactNode}) {
  return <div className="ev-field"><label htmlFor={id} id={`${id}-label`}>{label}</label>{children}</div>;
}
function Bar({kind,k,v}:{kind:"env"|"soc"|"eco";k:string;v:number}) {
  const available = isEsgScore(v);
  return (
    <div className={"ev-bar "+kind}>
      <div className="top"><span className="k">{k}</span><span className="v tabular">{recordedScore(v, 0)}</span></div>
      <div className="track">
        {available && <motion.span className="fill" initial={{width:0}} animate={{width:`${clamp(v)}%`}} transition={{duration:.9,ease:[.16,1,.3,1]}}/>}
      </div>
    </div>
  );
}
function Empty() {
  return (
    <div className="ev-empty">
      <div className="icon"/>
      <h4 className="display">No evaluation yet</h4>
      <p>Pick a preset or fill the parameters, then run evaluation to see the ESG score, risk level and SHAP explanation.</p>
    </div>
  );
}
// /predict/explain answers `probability` in percent but `base_value` and every
// `shap_value` as fractions of 1 (app/api/explain.py). Everything here is shown
// in percent, like the headline estimate, so base + contributions = f(x).
const pct = (fraction:number) => fraction*100;
const forestLabels: Record<string, string> = {
  budget: "Budget",
  co2_reduction: "Annual CO₂ reduction",
  social_impact: "Social impact",
  duration_months: "Project duration",
  budget_per_month: "Budget per month",
  co2_per_dollar: "CO₂ reduction per $1,000",
  efficiency_score: "Efficiency score",
  year: "Calculation year (UTC)",
  quarter: "Calculation quarter (UTC)",
};

// The API reports probabilities to two decimal places and fractions to
// six. Converting fractions to percentage points leaves four decimals.
const shapNumber = new Intl.NumberFormat("en-US", {
  useGrouping: false, minimumFractionDigits: 1, maximumFractionDigits: 4,
});
function signedEffect(fraction: number) {
  const points = pct(fraction);
  return (points > 0 ? "+" : "") + shapNumber.format(points || 0) + " pp";
}

export function ShapWaterfall({data}:{data:ExplainResponse}) {
  const feats = [...data.explanation].sort((a,b)=>Math.abs(b.shap_value)-Math.abs(a.shap_value));
  const max = Math.max(...feats.map(f=>Math.abs(f.shap_value))) || 1;
  return (
    <div className="shap">
      <div className="shap-head">
        <div>Model baseline<strong>E[f(X)] = {shapNumber.format(pct(data.base_value))}%</strong></div>
        <div>Model estimate<strong>f(x) = {shapNumber.format(data.probability)}%</strong></div>
      </div>
      <p className="muted">The numbers beside feature names are scaled model inputs. Signed values show each contribution in percentage points (pp). The longest bar marks the largest absolute contribution. Rounding can affect the sum.</p>
      <div className="shap-rows">
        {feats.map(f => {
          const width = Math.abs(f.shap_value) / max * 100;
          const tone = f.shap_value === 0 ? "neutral" : f.shap_value > 0 ? "pos" : "neg";
          return (
            <div className="shap-row" key={f.feature} data-feature={f.feature}>
              <div className="shap-label">
                <b title={f.feature}>{forestLabels[f.feature] ?? f.feature}</b>
                <span className="mono">{f.value.toFixed(4)}</span>
              </div>
              <div className="shap-track" aria-hidden="true">
                <motion.span className={"shap-fill " + tone} initial={{width:0}} animate={{width:`${width}%`}} transition={{duration:.7,ease:[.16,1,.3,1]}}/>
              </div>
              <span className={"shap-val " + tone}>{signedEffect(f.shap_value)}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
