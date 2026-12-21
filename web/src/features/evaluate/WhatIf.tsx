import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { onlineManager, useMutation } from "@tanstack/react-query";
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ReferenceDot, ResponsiveContainer } from "recharts";
import { evaluateApi, UnexpectedSaveError } from "@/api/endpoints/evaluate";
import type { EvaluateRequest, EvaluateProjectRequest, WhatIfRequest } from "@/api/types";
import { immediateCalculationOptions } from "@/app/queryClient";
import { ApiError, ReadTimeoutError, withReadDeadline } from "@/api/client";
import { formatProjectInput, formatRecordedNumber, isEsgScore } from "@/lib/format";
import { projectNumberError, type ProjectNumber } from "@/lib/projectNumbers";
import { isSessionEnded, session } from "@/lib/session";

/** The evaluate form and the last scored run, both possibly incomplete. */
type EvalInput = Partial<EvaluateRequest> & { total_score?: number };
type Props = { form: EvalInput; lastRun: EvalInput | null };

const SWEEP_OFFLINE = "Offline. Sweep stopped. Reconnect and select Run sweep to start again.";

/** Sweepable numeric fields of the evaluate request. */
type SweepPoint = { x: number; total: number | null };

type SweepKey = "budget_usd" | "co2_reduction_tons_per_year" | "social_impact_score";

const decimal = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
function displayNumber(n: number) {
  if (n > 0 && n < 0.01) return "<0.01";
  const label = decimal.format(n);
  // Rounding must not move an input into range or a score over a threshold.
  if (!Number.isInteger(n) && (label === decimal.format(Math.ceil(n)) || label === decimal.format(Math.floor(n)))) {
    return formatProjectInput(n);
  }
  return label;
}

const PARAMS = [
  { key: "budget_usd", label: "Budget (USD)", min: 50000, max: 500000,
    fmt: (v: number) => "$" + displayNumber(v), tick: (v: number) => "$" + Math.round(v / 1000) + "k" },
  { key: "co2_reduction_tons_per_year", label: "CO2 (t/yr)", min: 50, max: 800,
    fmt: (v: number) => displayNumber(v) + " t/yr", tick: (v: number) => decimal.format(v) + " t/yr" },
  { key: "social_impact_score", label: "Social (1-10)", min: 1, max: 10,
    fmt: (v: number) => displayNumber(v) + "/10", tick: (v: number) => decimal.format(v) + "/10" },
] as const;

/** A finite number, and nothing a missing field would have been coerced into. */
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

const metric = {
  budget: "budget_usd",
  co2_reduction: "co2_reduction_tons_per_year",
  social_impact: "social_impact_score",
  duration_months: "project_duration_months",
} as const satisfies Record<string, ProjectNumber>;

function validMetric(key: keyof typeof metric, value: unknown): value is number {
  if (!isNum(value)) return false;
  // Saved projects on the API's 0–10 scale can include values below the form minimum.
  if (key === "social_impact" && value >= 0 && value < 1) return true;
  return projectNumberError(metric[key], value) === null;
}

function appliedChange(d: number, unit = "", currency = false) {
  const magnitude = Math.abs(d);
  const number = currency ? decimal.format(magnitude) : magnitude.toLocaleString("en-US");
  if (d !== 0 && number === "0") {
    const bound = currency ? "$0.01" : "0.001";
    return (d > 0 ? "increase" : "decrease") + " <" + bound + unit;
  }
  return (d > 0 ? "+" : d < 0 ? "-" : "") + (currency ? "$" : "") + number + unit;
}

/**
 * The four perturbations /what-if computes, keyed as the response keys them.
 * Each row's amount is formatted from the change the server applied (see the
 * tornado memo below), never from a percentage written into this table.
 */
const TORNADO_ROWS = [
  { key: "budget",        name: "Budget", amount: (d: number) => appliedChange(d, "", true) },
  { key: "co2_reduction", name: "CO2",    amount: (d: number) => appliedChange(d, " t/yr") },
  { key: "social_impact", name: "Social", amount: (d: number) => appliedChange(d) },
  { key: "duration_months", name: "Duration", amount: (d: number) => appliedChange(d, " mo") },
] as const;

export function WhatIf({ form, lastRun }: Props) {
  const tornadoAbort = useRef<AbortController | null>(null);
  const wi = useMutation({
    ...immediateCalculationOptions,
    mutationFn: ({ inputs, signal }: { inputs: WhatIfRequest; signal: AbortSignal }) =>
      evaluateApi.whatIf(inputs, signal),
  });
  const base = lastRun || form;
  const [paramKey, setParamKey] = useState<SweepKey>("budget_usd");
  const [sweepData, setSweepData] = useState<SweepPoint[]>([]);
  const [sweepLoading, setSweepLoading] = useState(false);
  const [sweepError, setSweepError] = useState<string | null>(null);
  const [sweepPause, setSweepPause] = useState<number | null>(null);
  useEffect(() => {
    if (sweepPause === null) return;
    // A server pause only unlocks the button. Never replay a project on a timer.
    const timer = setTimeout(() => setSweepPause(null), sweepPause * 1000);
    return () => clearTimeout(timer);
  }, [sweepPause]);
  const sweepAbort = useRef<AbortController | null>(null);
  useEffect(() => {
    const unsubscribe = onlineManager.subscribe(online => {
      const current = sweepAbort.current;
      if (online || !current) return;
      sweepAbort.current = null;
      current.abort();
      setSweepError(SWEEP_OFFLINE);
      setSweepLoading(false);
    });
    return () => {
      unsubscribe();
      sweepAbort.current?.abort();
      sweepAbort.current = null;
    };
  }, []);

  const param = PARAMS.find(p=>p.key===paramKey)!;

  // Tornado on mount/lastRun change — debounced 400ms to avoid request avalanche.
  // lastRun is spread from a possibly-absent previous run, so fall back to the
  // live form. ?? rather than || so a legitimate 0 is not replaced.
  const budget = base?.budget_usd ?? form.budget_usd;
  const co2 = base?.co2_reduction_tons_per_year ?? form.co2_reduction_tons_per_year;
  const social = base?.social_impact_score ?? form.social_impact_score;
  const duration = base?.project_duration_months ?? form.project_duration_months;
  const country = base?.country ?? form.country;
  const category = base.category;
  const tornadoRequest = useMemo(() => {
    if (!country?.trim() || !validMetric("budget", budget) || !validMetric("co2_reduction", co2)
        || !validMetric("social_impact", social) || !validMetric("duration_months", duration)) return null;
    return {
      region: country,
      ...(category === undefined ? {} : { category }),
      budget,
      co2_reduction: co2,
      social_impact: social,
      duration_months: duration,
    };
  }, [budget, co2, social, duration, country, category]);
  const { mutate: startTornado, reset: resetTornado } = wi;
  const requestTornado = useCallback((inputs: WhatIfRequest) => {
    tornadoAbort.current?.abort();
    const controller = new AbortController();
    tornadoAbort.current = controller;
    startTornado({ inputs, signal: controller.signal });
  }, [startTornado]);
  useEffect(() => {
    resetTornado();
    if (!tornadoRequest) return;
    const id = setTimeout(() => requestTornado(tornadoRequest), 400);
    return () => {
      clearTimeout(id);
      tornadoAbort.current?.abort();
    };
  }, [tornadoRequest, requestTornado, resetTornado]);

  // Sweep: 12 points across the param range. The same 12 values are the X-axis
  // ticks, and the axis is numeric: recharts places a ReferenceDot only at a
  // position the axis has, and on a category axis that is just the ticks, so a
  // baseline that is not exactly one of them was never drawn.
  const sweepXs = Array.from({ length: 12 }, (_, i) => param.min + ((param.max - param.min) * i) / 11);
  // The sweep is twelve requests in a row, so it is bound to the session and to
  // this component for its whole length: it stops at a session change, at a
  // 401 or 403, and when the component goes. Swallowing every error used to
  // keep it going -- after a 401 ended the session the remaining requests went
  // out without a Bearer, and after an account switch with the next account's.
  const selectSweepParameter = (key: SweepKey) => {
    if (key === paramKey) return;
    sweepAbort.current?.abort();
    sweepAbort.current = null;
    setParamKey(key);
    setSweepData([]);
    setSweepError(null);
    setSweepLoading(false);
  };

  const runSweep = async () => {
    if (sweepPause !== null) return;
    sweepAbort.current?.abort();
    const ctrl = new AbortController();
    sweepAbort.current = ctrl;
    const epoch = session.epoch();
    const live = () => !ctrl.signal.aborted && session.isCurrent(epoch);
    // A stopped sweep shows none of its points; only the newest sweep owns the spinner.
    const stop = () => {
      if (sweepAbort.current !== ctrl) return;
      sweepAbort.current = null;
      setSweepLoading(false);
    };
    setSweepError(null);
    setSweepData([]);
    setSweepLoading(true);
    const points: SweepPoint[] = [];
    const xs = sweepXs;
    if (!tornadoRequest || !country) return stop();
    if (!onlineManager.isOnline()) {
      setSweepError(SWEEP_OFFLINE);
      return stop();
    }
    const sweepBase: EvaluateProjectRequest = {
      project_name: base?.project_name ?? "Project",
      country,
      region: country,
      ...(category === undefined ? {} : { category }),
      budget_usd: tornadoRequest.budget,
      co2_reduction_tons_per_year: tornadoRequest.co2_reduction,
      social_impact_score: tornadoRequest.social_impact,
      project_duration_months: tornadoRequest.duration_months,
    };
    for (const x of xs) {
      if (!live()) return stop();
      const override: Partial<EvaluateRequest> = { [param.key]: x };
      let score: number | undefined;
      try {
        // Bound each point, including its response body. Never queue the rest
        // of a stalled sweep or let an old answer complete a newer series.
        const response = await withReadDeadline(ctrl.signal, "Sweep point timed out", signal =>
          evaluateApi.evaluate({ ...sweepBase, ...override }, { signal }));
        score = response?.total_score;
      } catch (e) {
        if (!live() || isSessionEnded(e)) return stop();
        if (e instanceof ReadTimeoutError) {
          setSweepError(`Point ${points.length + 1} of ${xs.length} timed out. Select Run sweep to start again.`);
          return stop();
        }
        if (e instanceof UnexpectedSaveError) {
          setSweepError("Sweep stopped. " + e.message);
          return stop();
        }
        if (e instanceof ApiError && e.status === 429) {
          setSweepPause(e.retryAfterSeconds);
          setSweepError(e.retryAfterSeconds === null
            ? "Request limit reached. Sweep stopped. Please wait before starting a new sweep."
            : "Request limit reached. Sweep stopped. Select Run sweep to start again.");
          return stop();
        }
        if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
          // The session or the role refused it: the remaining points would be
          // refused too, or sent under a different session. Stop, and say so.
          setSweepError(e.status === 401 ? "Sweep stopped: sign in again." : "Sweep stopped: not available for your role.");
          return stop();
        }
        // Other failures leave this input without a score.
      }
      if (!live()) return stop();
      points.push({ x, total: isEsgScore(score) ? score : null });
    }
    setSweepData(points);
    if (points.every(point => point.total === null)) setSweepError("No valid scores were returned for this sweep.");
    stop();
  };

  const sweepScoredCount = sweepData.filter(point => point.total !== null).length;
  const baseScore = base?.total_score;
  const sensitivityBase = wi.data?.base?.total_score;
  const baselineMismatch = isEsgScore(baseScore) && isEsgScore(sensitivityBase) && baseScore !== sensitivityBase;

  const { tornado, invalidEffects } = useMemo(() => {
    const variations = wi.data?.variations;
    const rows: { key: string; label: string; delta: number; abs: number }[] = [];
    let invalidEffects = false;
    if (variations && isEsgScore(sensitivityBase) && !baselineMismatch) {
      for (const row of TORNADO_ROWS) {
        // An omitted scenario has no measured effect to display, even as zero.
        if (!Object.hasOwn(variations, row.key)) continue;
        const variation = variations[row.key];
        const before = wi.variables?.inputs[row.key];
        const after = variation?.new_value;
        const score = variation?.new_score;
        const delta = variation?.score_change;
        // The API reports scores and changes to two decimals. Only allow
        // floating point noise in the subtraction, never a change of 0.01 points.
        if (!validMetric(row.key, before) || !validMetric(row.key, after) || !isEsgScore(score) || !isNum(delta)
            || (after === before && delta !== 0) || Math.abs(score - sensitivityBase - delta) > 1e-9) {
          invalidEffects = true;
          continue;
        }
        // Label the applied change, including any clamping by the server.
        rows.push({ key: row.key, label: `${row.name} ${row.amount(after - before)}`, delta, abs: Math.abs(delta) });
      }
    }
    return { tornado: rows.sort((a, b) => b.abs - a.abs), invalidEffects };
  }, [wi.data, wi.variables, sensitivityBase, baselineMismatch]);

  const maxAbs = Math.max(0.5, ...tornado.map(t=>t.abs));
  // The baseline dot is the base form's own score at the base form's own value.
  // With no scored run behind `base` there is no baseline, so no dot: the old
  // `?? 50` drew one at 50 as if it were the score, and `?? param.min` placed
  // it at an x the form never had.
  const baseX = base?.[paramKey];
  const projectInRange = isNum(baseX) && baseX >= param.min && baseX <= param.max && isEsgScore(baseScore);
  const sensitivityProblem = wi.error instanceof ReadTimeoutError
    ? "Sensitivity timed out after 10 seconds. Retry when ready."
    : wi.isError ? "Sensitivity calculation failed."
    : wi.isSuccess && !isEsgScore(sensitivityBase) ? "Sensitivity did not return a valid ESG baseline."
    : baselineMismatch ? "Sensitivity returned a different ESG baseline. Retry or calculate the project again."
    : invalidEffects ? "Some score changes could not be verified and are hidden."
    : wi.isSuccess && tornado.length === 0 ? "No sensitivity results were returned."
    : null;

  return (
    <div className="card-body">
      <h2 className="display" style={{fontSize:24,margin:"0 0 4px"}}>What-If Sensitivity</h2>
      <p style={{color:"var(--muted)",fontSize:13,marginBottom:22}}>How total score reacts when you nudge each parameter</p>

      {/* Tornado */}
      <div className="eyebrow" style={{marginBottom:12}}>Sensitivity Tornado</div>
      {!tornadoRequest && (
        <p className="muted">Check the country, budget, CO₂ reduction, social impact and duration before comparing scenarios.</p>
      )}
      {tornadoRequest && (wi.isIdle || wi.isPending) && (
        <p className="muted" role="status">Calculating sensitivity…</p>
      )}
      {tornadoRequest && sensitivityProblem && (
        <>
          <p className="muted" role="alert">{sensitivityProblem}</p>
          <button type="button" className="wi-retry" onClick={() => requestTornado(tornadoRequest)}>Retry sensitivity</button>
        </>
      )}
      <div className="wi-tornado">
        {tornado.map(t => (
          <div key={t.key} className="wi-row">
            <div className="wi-lbl mono">{t.label}</div>
            <div className="wi-track">
              <div className={"wi-bar " + (t.delta === 0 ? "neutral" : t.delta > 0 ? "pos" : "neg")}
                   style={{width:`${(t.abs/maxAbs)*100}%`}}/>
            </div>
            <div className="wi-val tabular">{t.delta>=0?"+":""}{formatRecordedNumber(t.delta, 2)}</div>
          </div>
        ))}
      </div>

      {/* Sweep */}
      <div className="eyebrow" style={{marginTop:32,marginBottom:12}}>Live Sweep</div>
      <div style={{display:"flex",gap:8,flexWrap:"wrap",marginBottom:14}}>
        {PARAMS.map(p => (
          <button key={p.key}
            aria-pressed={paramKey === p.key}
            onClick={() => selectSweepParameter(p.key)}
            className={"ev-tab"+(paramKey===p.key?" active":"")}>
            {p.label}
          </button>
        ))}
        <button className="ev-btn" style={{marginLeft:"auto",padding:"8px 16px",fontSize:12}}
          onClick={runSweep} disabled={sweepLoading || sweepPause !== null || !tornadoRequest}>
          {sweepLoading ? "Sweeping…" : "Run sweep"}
        </button>
      </div>
      {(sweepPause !== null || sweepError) && (
        <div role="alert" className="wi-sweep-alert">
          {sweepPause !== null
            ? `Request limit reached. Sweep stopped. The server requested a pause of ${sweepPause} ${sweepPause === 1 ? "second" : "seconds"}.`
            : sweepError}
        </div>
      )}
      {sweepScoredCount > 0 && sweepScoredCount < sweepData.length && (
        <div role="status" style={{ fontSize: 13, marginBottom: 8 }}>
          {sweepScoredCount} of {sweepData.length} points scored. Gaps mark unavailable scores.
        </div>
      )}
      {sweepScoredCount > 0 && (
        <div className="wi-sweep">
          <ResponsiveContainer width="100%" height={260} minWidth={1}>
            <LineChart data={sweepData} margin={{ top: 14, right: 26, left: 0, bottom: 8 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--line-2)" vertical={false}/>
              <XAxis dataKey="x" type="number" domain={[param.min, param.max]} ticks={sweepXs}
                tickFormatter={param.tick} interval="preserveStartEnd" minTickGap={10} stroke="var(--muted)" fontSize={12}/>
              <YAxis width={36} domain={[0,100]} stroke="var(--muted)" fontSize={12}/>
              <Tooltip
                contentStyle={{background:"var(--bg-1)",border:"1px solid var(--line-2)",borderRadius:8,fontSize:12}}
                formatter={(v: unknown)=>[displayNumber(Number(v)),"ESG score"]}
                labelFormatter={(v: unknown)=>param.fmt(Number(v))}/>
              <Line type="linear" dataKey="total" connectNulls={false} stroke="var(--planet)" strokeWidth={2}
                dot={{r:3,fill:"var(--planet)"}} isAnimationActive={false}/>
              {projectInRange && (
                <ReferenceDot x={baseX} y={baseScore} r={6} fill="var(--bg-1)" stroke="var(--text)" strokeWidth={2}/>
              )}
            </LineChart>
          </ResponsiveContainer>
          {isNum(baseX) && isEsgScore(baseScore) && (
            <p>
              {projectInRange
                ? <>Ring · Last calculation at {param.fmt(baseX)} · ESG {displayNumber(baseScore)}/100</>
                : <>Last calculation · {param.fmt(baseX)} is outside the sweep range. ESG {displayNumber(baseScore)}/100.</>}
            </p>
          )}
          <details>
            <summary>View {sweepData.length} values</summary>
            <p>Only the selected input varies. Values may be rounded for display. Gaps indicate missing scores.</p>
            <table aria-label="Sweep results">
              <thead><tr><th scope="col">{param.label}</th><th scope="col">ESG score / 100</th></tr></thead>
              <tbody>
                {sweepData.map(({ x, total }) => (
                  <tr key={x}>
                    <th scope="row">{param.fmt(x)}</th>
                    <td>{total === null ? "Unavailable" : displayNumber(total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        </div>
      )}
    </div>
  );
}
