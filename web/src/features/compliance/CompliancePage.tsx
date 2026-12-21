import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { motion } from "framer-motion";
import { ApiError, postCalculation, ReadTimeoutError, withReadDeadline } from "@/api/client";
import { evaluationCountriesQuery } from "@/api/endpoints/evaluate";
import { immediateCalculationOptions, OfflineCalculationError } from "@/app/queryClient";
import { ProjectNumberFields } from "@/components/ProjectNumberFields";
import { validProjectNumbers } from "@/lib/projectNumbers";
import { isEsgScore } from "@/lib/format";
import "./compliance.css";

type CategoryResult = {
  score: number;
  status: "ready" | "partial" | "gap";
  gaps: string[];
};

type CSRDResult = {
  framework: string;
  framework_version: string;
  project_name: string;
  region: string;
  overall_readiness: number;
  status: string;
  audit_ready: boolean;
  weights?: Record<string, number>;
  categories: Record<string, CategoryResult>;
  missing_evidence: string[];
  recommended_actions: {
    category: string;
    priority: string;
    action: string;
    current_score: number;
  }[];
};

const PRESETS = [
  {
    id: "solar",
    label: "Solar Farm",
    body: {
      project_name: "Solar Farm France",
      country: "France",
      budget_usd: 250000,
      co2_reduction_tons_per_year: 400,
      social_impact_score: 8,
      project_duration_months: 24,
      category: "Solar Energy",
    },
  },
  {
    id: "refo",
    label: "Reforestation",
    body: {
      project_name: "Boreal Reforestation",
      country: "Canada",
      budget_usd: 180000,
      co2_reduction_tons_per_year: 320,
      social_impact_score: 9,
      project_duration_months: 36,
      category: "Reforestation",
    },
  },
  {
    id: "water",
    label: "Water Treatment",
    body: {
      project_name: "Urban Water Grid",
      country: "Spain",
      budget_usd: 120000,
      co2_reduction_tons_per_year: 180,
      social_impact_score: 9,
      project_duration_months: 20,
      category: "Water Treatment",
    },
  },
  {
    id: "tiny",
    label: "Small pilot",
    body: {
      project_name: "Small Pilot",
      country: "Germany",
      budget_usd: 5000,
      co2_reduction_tons_per_year: 10,
      social_impact_score: 3,
      project_duration_months: 4,
      category: "Other",
    },
  },
];

const CATEGORY_LABELS: Record<string, string> = {
  E1_Climate: "E1 · Climate Change",
  E3_Water: "E3 · Water & Marine",
  E4_Biodiversity: "E4 · Biodiversity",
  S1_Workforce: "S1 · Own Workforce",
  G1_Governance: "G1 · Business Conduct",
};

// The engine derives flags from numeric inputs and category rules. It never
// inspects evidence. Keep its exact language available for traceability.
const flagQuestions = new Map([
  ["Low CO2 reduction - Scope 1+2 inventory required", "Where are Scope 1 and 2 emissions recorded?"],
  ["Short duration - transition plan not demonstrable", "Which transition milestones are documented for this project period?"],
  ["Missing Scope 3 emissions disclosure", "Where does the project report Scope 3 emissions?"],
  ["Missing water risk assessment", "Which assessment covers water risks at this site?"],
  ["No water consumption baseline", "Which period and measurements define baseline water use?"],
  ["No biodiversity impact assessment", "How has the project assessed its impact on biodiversity?"],
  ["Missing site-level ecosystem analysis", "Which study describes ecosystems at this site?"],
  ["Low social impact - workforce policies not documented", "Which workforce policies apply to this project?"],
  ["Missing supplier code of conduct (S2)", "Which code of conduct applies to suppliers?"],
  ["Low budget - governance framework insufficient", "Who approves decisions and oversees this project?"],
  ["No formal anti-corruption policy disclosed", "Where is the applicable anti-corruption policy documented?"],
]);

const reviewQuestion = (flag: string) =>
  flagQuestions.get(flag) ?? "Which project records address this screening flag?";

const categoryKeys = Object.keys(CATEGORY_LABELS);
const band = (score: number) => score >= 80 ? "ready" : score >= 60 ? "partial" : "gap";

function checkDisplayFields(data: CSRDResult, submitted: { project_name: string; country: string }) {
  const cats = data?.categories;
  if (!isEsgScore(data?.overall_readiness) || !cats || typeof cats !== "object" || Array.isArray(cats)
    || !submitted.project_name.trim() || data.project_name !== submitted.project_name
    || data.region !== submitted.country || typeof data.framework_version !== "string"
    || !Array.isArray(data.recommended_actions)
    || !data.recommended_actions.every(a => {
      if (!categoryKeys.includes(a?.category) || typeof a.action !== "string" || !a.action.trim()) return false;
      const item = cats[a.category];
      return isEsgScore(item?.score) && item.score === a.current_score
        && Array.isArray(item.gaps) && item.gaps.includes(a.action)
        && a.priority === (item.score < 60 ? "high" : "medium");
    })
    || Object.values(cats).some(c => c?.gaps != null &&
      (!Array.isArray(c.gaps) || !c.gaps.every(g => typeof g === "string")))) {
    throw new Error("Invalid screening result");
  }
}

// The API's overall band alone does not determine the five-category threshold.
// Only interpret the flag when its inputs and reported weighted total agree.
function screeningVerdict(data: CSRDResult) {
  const { weights, categories, overall_readiness: total } = data;
  if (data.framework !== "CSRD_ESRS" || !weights || data.status !== band(total)
    || Object.keys(weights).length !== categoryKeys.length
    || Object.keys(categories).length !== categoryKeys.length) return null;

  let sum = 0, weighted = 0;
  let met = total >= 80;
  for (const key of categoryKeys) {
    const item = categories[key], weight = weights[key];
    if (!isEsgScore(item?.score) || item.status !== band(item.score) || !Array.isArray(item.gaps)
      || !Number.isFinite(weight) || weight <= 0 || weight > 1) return null;
    sum += weight;
    weighted += weight * item.score;
    if (item.score < 60) met = false;
  }
  // Python round(x, 1) uses ties-to-even. Of the exact binary ties for
  // non-negative tenths, .25 rounds down and .75 rounds up as in toFixed.
  const rounded = weighted % 1 === 0.25 ? Math.floor(weighted) + 0.2 : Number(weighted.toFixed(1));
  if (Math.abs(sum - 1) > 1e-9 || total !== rounded
    || data.audit_ready !== met) return null;
  return met;
}

function UnverifiedFigures({ data }: { data: CSRDResult }) {
  const available = Object.entries(data.categories).filter(([, item]) => isEsgScore(item?.score));
  const present = available.filter(([key]) => categoryKeys.includes(key)).length;
  return (
    <div className="csrd-review">
      <div className="meta">
        <div><b>Project:</b> {data.project_name}</div>
        <div><b>Internal threshold:</b> Unverified</div>
      </div>
      <p role="alert">
        {present < categoryKeys.length
          ? `Only ${present} of ${categoryKeys.length} category scores could be read.`
          : "The category scores, weights or threshold could not be verified."}
        {" "}Do not use these numbers for a decision. Run the check again.
      </p>
      <details>
        <summary>Inspect unverified figures</summary>
        <div className="big-score s-unknown">Reported score {data.overall_readiness}<span>/100</span></div>
        <p>Framework version {data.framework_version || "not reported"}</p>
        {available.map(([key, item]) => (
          <div className="cat" key={key}>
            <div className="cat-head">
              <span>{categoryKeys.includes(key) ? CATEGORY_LABELS[key] : key}</span>
              <b>{item.score}</b>
            </div>
            {!!item.gaps?.length && <>
              <small>Unverified rule wording</small>
              <ul className="gaps">{item.gaps.map((gap, i) => <li key={i}>{gap}</li>)}</ul>
            </>}
          </div>
        ))}
      </details>
    </div>
  );
}

function countryRejected(error: unknown) {
  if (!(error instanceof ApiError) || error.status !== 422) return false;
  const detail = (error.body as { detail?: unknown } | null)?.detail;
  return Array.isArray(detail) && detail.some(item =>
    Array.isArray(item?.loc) && item.loc.length === 2 && item.loc[0] === "body" && item.loc[1] === "country");
}

// Fetch the catalogue only on a field-specific rejection. A missing catalogue
// must not force a new value or prevent correction by hand.
function CountryCorrection({ choose, onRetry }: { choose: (value: string) => void; onRetry: () => void }) {
  const { data, isPaused, isFetching, isError, refetch } = useQuery(evaluationCountriesQuery);
  if (isPaused) return <small role="status">Reconnect to load supported countries or type the full name.</small>;
  if (isFetching) return <small role="status">Loading supported countries…</small>;
  if (isError || !data) return (
    <>
      <small role="status">Could not load supported countries. You can still type the full name.</small>
      <button type="button" className="csrd-retry" onClick={() => {
        onRetry();
        void refetch({ cancelRefetch: false });
      }}>Retry countries</button>
    </>
  );
  return (
    <label>
      Supported countries
      <select value="" onChange={event => choose(event.target.value)}>
        <option value="" disabled>Choose a country</option>
        {Object.keys(data).sort().map(country => <option key={country} value={country}>{country}</option>)}
      </select>
    </label>
  );
}

export function CompliancePage() {
  const [form, setForm] = useState(PRESETS[0].body);
  const [active, setActive] = useState("solar");

  const draft = useRef<HTMLFormElement>(null);
  const countryInput = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const missingName = !form.project_name.trim();
  const missingCountry = !form.country.trim();
  const ready = !missingName && !missingCountry && validProjectNumbers(form);

  const mut = useMutation({
    ...immediateCalculationOptions,
    mutationFn: async (body: typeof form) => {
      const result = await withReadDeadline(undefined, "Screening timed out.", signal =>
        postCalculation<CSRDResult>("/compliance/csrd", { ...body, name: body.project_name }, signal));
      checkDisplayFields(result, body);
      return result;
    },
  });
  // Each edit and preset creates a fresh draft. An older response belongs
  // only to the immutable object submitted by that click.
  const changed = mut.variables != null && mut.variables !== form;
  const rejected = !changed && countryRejected(mut.error);
  const timedOut = mut.error instanceof ReadTimeoutError;
  const verdict = !changed && mut.data ? screeningVerdict(mut.data) : null;

  useEffect(() => {
    // Don't take focus back from a user who has moved on during the request.
    if (changed || (document.activeElement !== document.body && !draft.current?.contains(document.activeElement))) return;
    if (rejected) countryInput.current?.focus();
    else if (mut.data) heading.current?.focus();
  }, [changed, mut.data, rejected]);

  const verifiedWeights = verdict === null ? undefined : mut.data?.weights;

  const update = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => {
    setForm(f => ({ ...f, [k]: v }));
    setActive("");
  };

  const applyPreset = (id: string) => {
    const p = PRESETS.find((x) => x.id === id);
    if (p) {
      setForm({ ...p.body });
      setActive(id);
    }
  };

  return (
    <div className="compliance-page">
      <header className="csrd-header">
        <h1>CSRD / ESRS screening</h1>
        <p className="muted">
          SORA estimates five category scores from project inputs. It does not examine documents or certify compliance.
          Use the questions below to check project records. A flag alone cannot establish that a document is missing.
        </p>
      </header>

      <h2 id="csrd-samples">Examples with synthetic data</h2>
      <div className="csrd-presets" role="group" aria-labelledby="csrd-samples">
        {PRESETS.map((p) => (
          <button
            key={p.id}
            className="preset"
            type="button"
            aria-pressed={active === p.id}
            onClick={() => applyPreset(p.id)}
          >
            {p.label}
          </button>
        ))}
      </div>

      <form className="csrd-form" ref={draft} noValidate onSubmit={event => {
        event.preventDefault();
        if (ready && !mut.isPending) mut.mutate(form);
      }}>
        <div className="row">
          <div className="csrd-field">
            <label htmlFor="csrd-name">Project name</label>
            <input id="csrd-name" required value={form.project_name}
              aria-invalid={missingName} aria-describedby={missingName ? "csrd-name-error" : undefined}
              onChange={e => update("project_name", e.target.value)} />
            {missingName && <small id="csrd-name-error" role="alert">Enter the project name.</small>}
          </div>
          <div className="csrd-field">
            <label htmlFor="csrd-country">Country</label>
            <input id="csrd-country" ref={countryInput} required value={form.country}
              aria-invalid={missingCountry || rejected}
              aria-describedby={missingCountry || rejected ? "csrd-country-error" : undefined}
              onChange={e => update("country", e.target.value)} />
            {(missingCountry || rejected) && (
              <small id="csrd-country-error" role="alert">
                {rejected ? "Country not accepted. Check the full English name and capitalization, e.g. France."
                  : "Enter a country, e.g. France."}
              </small>
            )}
            {rejected && <CountryCorrection onRetry={() => countryInput.current?.focus()} choose={value => {
              update("country", value);
              countryInput.current?.focus();
            }} />}
          </div>
          <label>
            Category
            <input
              value={form.category}
              onChange={(e) => update("category", e.target.value)}
            />
          </label>
        </div>
        <div className="row">
          <ProjectNumberFields form={form} onChange={update} prefix="csrd" className="csrd-number" />
        </div>
        <button
          className="primary"
          disabled={mut.isPending || !ready}
          type="submit"
        >
          {mut.isPending ? "Assessing…" : "Run CSRD/ESRS check"}
        </button>
      </form>

      {changed && !timedOut && <p role="status">
        {mut.isPending
          ? "Checking the previous inputs. This draft has not been submitted."
          : "Inputs changed. Run the check again to see results for this draft."}
      </p>}
      {timedOut && <div className="err" role="alert">
        {changed ? "The previous check timed out. Run the check for this draft."
          : "Screening timed out. Your inputs are still here. Run the check again."}
      </div>}
      {!changed && mut.data && verdict === null && (
        <section className="csrd-result">
          <h2 ref={heading} tabIndex={-1}>Screening needs review</h2>
          <UnverifiedFigures data={mut.data} />
        </section>
      )}
      {!changed && mut.data && verdict !== null && (
        <motion.section
          className="csrd-result"
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          key={mut.data.project_name + mut.data.overall_readiness}
        >
          <h2 ref={heading} tabIndex={-1}>Screening result</h2>
          <div className="overall">
            <div className={`big-score s-${verdict ? "ready" : "partial"}`}>
              {mut.data.overall_readiness}
              <span>/100</span>
            </div>
            <div className="meta">
              <div><b>Project:</b> {mut.data.project_name}</div>
              <div>
                <b>Internal threshold:</b>{" "}
                {verdict ? "Met" : "Below threshold"}
              </div>
              <div>Requires at least 80 overall and at least 60 in each of five categories.</div>
              <div>The overall score is the weighted sum of category scores, rounded to one decimal.</div>
              <div><b>Framework:</b> {mut.data.framework_version}</div>
            </div>
          </div>

          <h3>ESRS categories</h3>
          <div className="cats">
            {Object.entries(mut.data.categories)
              .filter(([, v]) => isEsgScore(v?.score))
              .map(([k, v]) => (
              <div key={k} className={`cat s-${band(v.score)}`}>
                <div className="cat-head">
                  <span>{categoryKeys.includes(k) ? CATEGORY_LABELS[k] : k}</span>
                  <b>{v.score}</b>
                </div>
                {verifiedWeights && <small>Weight {Number((verifiedWeights[k] * 100).toFixed(2))}%</small>}
                <div className="bar">
                  <div className="fill" style={{ width: `${v.score}%` }} />
                </div>
                {(v.gaps?.length ?? 0) > 0 && (
                  <>
                    <ul className="gaps">
                      {v.gaps.map((g, i) => <li key={i}>{reviewQuestion(g)}</li>)}
                    </ul>
                    <details>
                      <summary>Show rule wording</summary>
                      <p>Generated from inputs only. No documents were checked.</p>
                      <ul className="gaps">
                        {v.gaps.map((g, i) => <li key={i}>{g}</li>)}
                      </ul>
                    </details>
                  </>
                )}
              </div>
            ))}
          </div>

          {mut.data.recommended_actions.length > 0 && (
            <>
              <h3>Items to verify</h3>
              <ol className="actions">
                {mut.data.recommended_actions.map((a, i) => (
                  <li key={i} className={`prio-${a.priority}`}>
                    <span className="prio-tag">{a.priority}</span>
                    <div className="csrd-action-detail">
                      <b>{CATEGORY_LABELS[a.category]}</b>
                      <span>{reviewQuestion(a.action)}</span>
                    </div>
                  </li>
                ))}
              </ol>
            </>
          )}
        </motion.section>
      )}

      {!changed && !rejected && !timedOut && mut.error && (
        <div className="err" role="alert">
          {mut.error instanceof OfflineCalculationError ? mut.error.message
            : "Could not confirm the screening result. Check the project inputs and try again."}
        </div>
      )}
    </div>
  );
}

export default CompliancePage;
