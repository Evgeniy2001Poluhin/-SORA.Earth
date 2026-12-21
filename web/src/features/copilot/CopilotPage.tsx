import { ApiError } from "@/api/client";
import { useAuth } from "@/store/auth";
import { useState, useRef, useCallback, useEffect } from "react";
import { MarkdownAnswer } from "./MarkdownAnswer";
import { SessionsSidebar } from "./SessionsSidebar";
import { useMutation } from "@tanstack/react-query";
import { useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";
import { copilotApi, shapValuesFromExplain } from "@/api/endpoints/copilot";
import type { CopilotCompliance, CopilotRequest, CopilotResponse, CopilotShapValue } from "@/api/endpoints/copilot";
import "./copilot.css";
import { errorMessage } from "@/lib/errors";
import { isSessionEnded, session, SessionChangedError } from "@/lib/session";

interface FormValues {
  probability: number;
  budget: number;
  co2_reduction: number;
  social_impact: number;
  duration_months: number;
  co2_per_dollar: number;
}

type PresetKey = "HIGH" | "MODERATE" | "LOW";

// social_impact is on the API scale, 0-10 (app/scales.py). These are the same
// projects the 0-100 model-scale values described: 85 -> 8.5, 60 -> 6, 30 -> 3.
const PRESETS: Record<PresetKey, FormValues> = {
  HIGH:     { probability: 0.87, budget: 2000000, co2_reduction: 8000, social_impact: 8.5, duration_months: 18, co2_per_dollar: 4.0 },
  MODERATE: { probability: 0.55, budget: 1500000, co2_reduction: 3000, social_impact: 6, duration_months: 24, co2_per_dollar: 2.0 },
  LOW:      { probability: 0.22, budget: 5000000, co2_reduction: 800,  social_impact: 3, duration_months: 36, co2_per_dollar: 0.4 },
};

const PRESET_KEYS: PresetKey[] = ["HIGH", "MODERATE", "LOW"];

/** What the page shows. A field the source does not carry is null and renders as
 *  "unknown": never a stand-in value (F018, F019, F021). */
interface ShownResult extends Omit<CopilotResponse, "probability" | "model_version"> {
  probability: number | null;
  forestPercent?: number;
  model_version: string | null;
}

/** Two decimals, or "unknown" for anything that is not a finite number. A real 0 is "0.00" (F022). */
const fmt2 = (x: unknown): string => (typeof x === "number" && Number.isFinite(x) ? x.toFixed(2) : "unknown");

/** An answer from /copilot/explain. This page never sends a model_version, so the one
 *  the answer carries is the backend's own default ("v5"), not a record of the model
 *  that scored. It is shown as unknown until the backend reports the real model (F019). */
function fromExplain(r: CopilotResponse): ShownResult {
  return { ...r, model_version: null };
}

/** The sentinel's verdict in words. It is a keyword scan, not a compliance check, so it
 *  counts flags and never says PASS or FAIL (F024). */
function heuristicScreen(c: CopilotCompliance) {
  const flags = c.pii_findings.length + c.bias_findings.length + c.policy_violations.length;
  const scanned = c.redacted_text.trim() !== "";
  const label = !scanned
    ? "heuristic screen: no text scanned"
    : flags === 0
    ? "heuristic screen: no flags"
    : `heuristic screen: ${flags} ${flags === 1 ? "flag" : "flags"}`;
  const tone = !scanned ? "warn" : flags === 0 ? "pass" : c.risk_score >= 0.5 ? "fail" : "warn";
  return { label, tone };
}

/** Raised when no usable SHAP values came back, so the explanation was never requested. */
class ExplainUnavailableError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "ExplainUnavailableError";
  }
}

/** The model's own attributions for the form's current inputs (F016, F017). The copilot
 *  request carries these, never constants. A failure stops the flow before any copilot call. */
async function shapFor(v: FormValues, signal?: AbortSignal) {
  let answer;
  try {
    answer = await copilotApi.shapFor({
      budget_usd: Number(v.budget),
      co2_reduction_tons_per_year: Number(v.co2_reduction),
      social_impact_score: Number(v.social_impact),
      project_duration_months: Number(v.duration_months),
    }, signal);
  } catch (e: unknown) {
    if (isSessionEnded(e)) throw e;
    throw new ExplainUnavailableError("No SHAP values came back in a complete response. Check the inputs and try again.");
  }
  signal?.throwIfAborted();
  try {
    return { effects: shapValuesFromExplain(answer), forestPercent: answer.probability };
  } catch (e: unknown) {
    throw new ExplainUnavailableError(errorMessage(e));
  }
}

function requestFor(v: FormValues, shap_values: CopilotShapValue[]): CopilotRequest {
  return {
    probability: Number(v.probability),
    features: {
      budget: Number(v.budget),
      co2_reduction: Number(v.co2_reduction),
      social_impact: Number(v.social_impact),
      duration_months: Number(v.duration_months),
      co2_per_dollar: Number(v.co2_per_dollar),
    },
    shap_values,
  };
}

function failureText(e: unknown): string {
  if (e instanceof ExplainUnavailableError) return e.message;
  if (e instanceof ApiError && e.status === 401) return "Sign in again to continue.";
  if (e instanceof ApiError && e.status === 403) return "This action is unavailable for your role.";
  if (e instanceof ApiError && e.status === 422) return "Check the project inputs and try again.";
  return "The assistant is unavailable. Try again later.";
}

export function CopilotPage() {
  const signedIn = useAuth(s => Boolean(s.user));
  const { register, handleSubmit, reset, control } = useForm<FormValues>({ defaultValues: PRESETS.HIGH });
  const [result, setResult] = useState<ShownResult | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  // What had arrived when the user pressed Stop; null unless a stream was stopped.
  const [stoppedText, setStoppedText] = useState<string | null>(null);
  const [activePreset, setActivePreset] = useState<PresetKey | null>("HIGH");
  // useWatch rather than watch(): the value is only read to render a label, and
  // watch() returns a new function result on every render, which the React
  // Compiler cannot memoize.
  const probability = useWatch({ control, name: "probability" });
  const [streamMode, setStreamMode] = useState(false);
  const [streamingText, setStreamingText] = useState("");
  const [streaming, setStreaming] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null);
  const [sidebarTick, setSidebarTick] = useState(0);
  // Leaving the page -- or a session change unmounting it -- stops the stream,
  // and nothing that arrives afterwards is acted on.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const loadSession = useCallback(async (id: string) => {
    try {
      const s = await copilotApi.getSession(id);
      setCurrentSessionId(s.id);
      const lastAssistant = [...s.messages].reverse().find((m) => m.role === "assistant");
      if (lastAssistant) {
        setStreamingText(lastAssistant.content);
        // A saved chat keeps its messages and nothing else: no probability and no
        // model version were stored with them, so neither is shown (F018, F019).
        setStoppedText(null);
        setResult({
          verdict: { label: "Restored", level: "info" },
          probability: null,
          confidence: "restored",
          key_drivers: { positive: [], negative: [] },
          risks: [],
          recommendation: lastAssistant.content,
          model_version: null,
          explanation_mode: "restored",
        });
      }
      toast.success("Loaded chat");
    } catch (e: unknown) {
      if (isSessionEnded(e) || !mounted.current) return;
      toast.error("Load failed: " + failureText(e));
    }
  }, []);

  const newChat = useCallback(() => {
    setCurrentSessionId(null);
    setResult(null);
    setStoppedText(null);
    setStreamingText("");
    setActivePreset("HIGH");
    reset(PRESETS.HIGH);
  }, [reset]);

  const mut = useMutation({
    mutationFn: async (v: FormValues) => {
      const epoch = session.epoch();
      const { effects, forestPercent } = await shapFor(v);
      session.assertCurrent(epoch);
      if (!mounted.current) throw new SessionChangedError();
      const body = requestFor(v, effects);
      if (currentSessionId) body.session_id = currentSessionId;
      return { ...fromExplain(await copilotApi.explain(body)), forestPercent };
    },
    onMutate: () => { setFailure(null); setStoppedText(null); },
    onSuccess: (r) => { if (!mounted.current) return; setResult(r); if (r.session_id) setCurrentSessionId(r.session_id); setSidebarTick(t=>t+1); toast.success("Explanation generated"); },
    onError: (e: unknown) => {
      if (isSessionEnded(e) || !mounted.current) return;
      // The previous explanation was for other inputs; do not leave it on screen beside the error.
      setResult(null);
      setFailure(failureText(e));
      toast.error("Failed: " + failureText(e));
    },
  });

  const submit = (v: FormValues) => { setActivePreset(null); mut.mutate(v); };
  const applyPreset = (k: PresetKey) => { setActivePreset(k); reset(PRESETS[k]); mut.mutate(PRESETS[k]); };

  const runStream = async (v: FormValues) => {
    // One controller per stream: Stop aborts it, and the request carries its signal.
    const controller = new AbortController();
    abortRef.current = controller;
    setStreaming(true);
    setStreamingText("");
    setStoppedText(null);
    setResult(null);
    setFailure(null);
    setActivePreset(null);
    let acc = "";
    let finished = false;
    const epoch = session.epoch();
    try {
      const { effects, forestPercent } = await shapFor(v, controller.signal);
      session.assertCurrent(epoch);
      controller.signal.throwIfAborted();
      const body = requestFor(v, effects);
      if (currentSessionId) body.session_id = currentSessionId;
      for await (const ev of copilotApi.explainStream(body, { signal: controller.signal })) {
        if (!mounted.current) return;
        if (ev.type === "meta") {
          if (ev.session_id) { setCurrentSessionId(ev.session_id); setSidebarTick(t=>t+1); }
        } else if (ev.type === "token") {
          acc += ev.value;
          setStreamingText(acc);
        } else if (ev.type === "done") {
          finished = true;
          // The stream carries no model version (its meta and done events have none), so none is shown (F021).
          setResult({
            verdict: { label: "Streamed", level: "info" },
            probability: Number(v.probability),
            forestPercent,
            confidence: "streaming",
            key_drivers: { positive: [], negative: [] },
            risks: [],
            recommendation: acc.trim(),
            model_version: null,
            explanation_mode: "stream",
            sources: ev.sources,
            compliance: ev.compliance,
          });
        }
      }
      if (!mounted.current) return;
      if (controller.signal.aborted && !finished) {
        // The stream closed after Stop, before done: keep what arrived, marked as incomplete.
        setStoppedText(acc.trim());
        toast("Stream stopped");
      } else {
        toast.success("Stream complete");
      }
    } catch (e: unknown) {
      if (!mounted.current || (isSessionEnded(e) && !controller.signal.aborted)) return;
      if (controller.signal.aborted && !finished) {
        // A fetch aborted by Stop rejects here. That is the user's choice, not a failure.
        setStoppedText(acc.trim());
        toast("Stream stopped");
      } else {
        setFailure(failureText(e));
        toast.error(e instanceof ExplainUnavailableError ? failureText(e) : "Stream failed: " + failureText(e));
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      if (mounted.current) setStreaming(false);
    }
  };

  const heuristic = result?.compliance ? heuristicScreen(result.compliance) : null;

  return (
    <div className="copilot-layout">
      {signedIn && <SessionsSidebar
        currentId={currentSessionId}
        onSelect={loadSession}
        onNew={newChat}
        refreshToken={sidebarTick}
      />}
      <div className="copilot-main">
    <div className="copilot-page">
      <div className="copilot-hero">
        <div className="eyebrow">AI Co-Pilot · Explainability Layer</div>
        <h1>Why this <em>prediction</em>?</h1>
        <p>Explore which inputs influenced this experimental estimate. Check the explanation against the project data before using it. The model has not been validated for funding decisions.</p>
      </div>

      <div className="copilot-grid">
        <form className="copilot-form" onSubmit={handleSubmit(submit)}>
          <h3>Project Inputs</h3>

          <div className="preset-row">
            {PRESET_KEYS.map((k) => (
              <button
                key={k}
                type="button"
                className={"preset-btn" + (activePreset === k ? " active" : "")}
                onClick={() => applyPreset(k)}
              >
                {k}
              </button>
            ))}
          </div>

          <div className="row">
            <label>Probability ({fmt2(probability)})</label>
            <input type="range" min={0} max={1} step={0.01} {...register("probability", { valueAsNumber: true })} />
          </div>
          <div className="row"><label>Budget (USD)</label><input type="number" {...register("budget", { valueAsNumber: true })} /></div>
          <div className="row"><label>CO2 reduction (t/yr)</label><input type="number" {...register("co2_reduction", { valueAsNumber: true })} /></div>
          <div className="row"><label>Social impact (0–10)</label><input type="number" min={0} max={10} step={0.5} {...register("social_impact", { valueAsNumber: true })} /></div>
          <div className="row"><label>Duration (months)</label><input type="number" {...register("duration_months", { valueAsNumber: true })} /></div>
          <div className="row"><label>CO2 per dollar</label><input type="number" step="0.1" {...register("co2_per_dollar", { valueAsNumber: true })} /></div>

          <div className="row" style={{display:"flex",alignItems:"center",gap:"10px",margin:"8px 0"}}>
            <label style={{display:"flex",alignItems:"center",gap:"6px",cursor:"pointer",fontSize:"13px"}}>
              <input type="checkbox" checked={streamMode} onChange={(e)=>setStreamMode(e.target.checked)} />
              <span>⃡ Stream mode (token-by-token)</span>
            </label>
            
          </div>
          {!streamMode ? (
            <button className="btn-primary" type="submit" disabled={mut.isPending || streaming}>
              {mut.isPending ? "Generating..." : "Generate AI Explanation"}
            </button>
          ) : (
            <>
              <button className="btn-primary" type="button" disabled={streaming}
                onClick={() => handleSubmit(runStream)()}>
                {streaming ? "Streaming..." : "⡡ Stream AI Explanation"}
              </button>
              {streaming && (
                <button className="copilot-stop-btn" type="button" onClick={() => { abortRef.current?.abort(); }}>
                  Stop
                </button>
              )}
            </>
          )}
        </form>

        <div className="copilot-result">
          {failure && (
            <div className="copilot-failure" role="alert">
              <strong>No explanation was generated.</strong> {failure}
            </div>
          )}
          {streaming && (
            <div className="streaming-block" style={{padding:"20px",lineHeight:"1.6",fontSize:"14px"}}>
              <div className="section-title">⡡ Streaming...</div>
              <div style={{whiteSpace:"normal"}}><MarkdownAnswer content={streamingText} /><span className="cursor-blink">▊</span></div>
            </div>
          )}
          {stoppedText !== null && !streaming && (
            <div className="copilot-stopped">
              <MarkdownAnswer content={stoppedText} />
              <span className="copilot-stopped-marker">(stopped)</span>
            </div>
          )}
          {!result && !streaming && !failure && stoppedText === null && (
            <div className="copilot-empty">
              <div className="copilot-empty-orb" />
              <p>No explanation yet</p>
              <p className="hint">Pick a preset or fill the form to get started</p>
            </div>
          )}
          {result && (
            <>
              <div className="result-head">
                <span className={"verdict-badge verdict-" + result.verdict.level}>
                  {result.verdict.label}
                </span>
                <span className="confidence-chip">Mode · {result.confidence}</span>
              </div>

              <div className="prob-display">
                {typeof result.probability === "number" && Number.isFinite(result.probability) ? (
                  <>
                    <span className="prob-value">{(result.probability * 100).toFixed(0)}</span>
                    <span className="prob-value-suffix">/ 100</span>
                  </>
                ) : (
                  <span className="prob-value">unknown</span>
                )}
                <div className="prob-value-label">Success probability (your assumption)</div>
              </div>

              {result.forestPercent !== undefined && (
                <p className="hint">
                  SHAP explains the experimental model estimate of {result.forestPercent.toFixed(2)}%.
                  Your probability is a separate scenario assumption. The model uses an administrative
                  proxy for success and has no independent outcome validation.
                </p>
              )}

              {result.key_drivers.positive.length > 0 && (
                <>
                  <div className="section-title">Positive Drivers</div>
                  {result.key_drivers.positive.map((d, i) => (
                    <div key={i} className="driver-card driver-positive">
                      <span className="driver-feature">{d.feature_label}</span>
                      {d.shap_value !== undefined && <span className="shap-value">+{d.shap_value.toFixed(3)}</span>}
                      {d.shap_value === undefined && d.note && <span className="shap-value">{d.note}</span>}
                    </div>
                  ))}
                </>
              )}

              {result.key_drivers.negative.length > 0 && (
                <>
                  <div className="section-title neg">Negative Drivers</div>
                  {result.key_drivers.negative.map((d, i) => (
                    <div key={i} className="driver-card driver-negative">
                      <span className="driver-feature">{d.feature_label}</span>
                      {d.shap_value !== undefined && <span className="shap-value">{d.shap_value.toFixed(3)}</span>}
                      {d.shap_value === undefined && d.note && <span className="shap-value">{d.note}</span>}
                    </div>
                  ))}
                </>
              )}

              {result.risks.length > 0 && (
                <>
                  <div className="section-title risk">Risks</div>
                  {result.risks.map((r, i) => (
                    <div key={i} className="risk-item">{r}</div>
                  ))}
                </>
              )}

              <div className="recommendation-block">
                <MarkdownAnswer content={result.recommendation} />
              </div>
              {result.sources && result.sources.length > 0 && (
                <>
                  <div className="section-title" style={{marginTop: 22}}>Sources Retrieved Knowledge</div>
                  {result.sources.map((s, i) => (
                    <div key={i} className="source-card">
                      <div className="source-head">
                        <span className="source-title">{s.title}</span>
                        <span className="source-meta">
                          <span className={"cat-chip cat-" + s.category}>{s.category.replace("_"," ")}</span>
                          {/* 1 - cosine distance (app/services/rag/retriever.py): a similarity, not a probability. */}
                          <span className="score-chip">similarity {fmt2(s.score)}</span>
                        </span>
                      </div>
                      <p className="source-excerpt">{s.excerpt}</p>
                    </div>
                  ))}
                </>
              )}

              {result.compliance && heuristic && (
                <>
                  <div className={"sentinel-badge sentinel-" + heuristic.tone}>
                    <span className="sentinel-icon">{heuristic.tone === "pass" ? "✓" : "⚠"}</span>
                    <span className="sentinel-label">{heuristic.label}</span>
                    <span className="sentinel-meta">risk index {fmt2(result.compliance.risk_score)}</span>
                    {result.compliance.pii_findings.length > 0 && (
                      <span className="sentinel-meta">PII {result.compliance.pii_findings.length}</span>
                    )}
                    {result.compliance.bias_findings.length > 0 && (
                      <span className="sentinel-meta">bias {result.compliance.bias_findings.length}</span>
                    )}
                    {result.compliance.policy_violations.length > 0 && (
                      <span className="sentinel-meta">policy {result.compliance.policy_violations.length}</span>
                    )}
                  </div>
                  <div className="sentinel-note">Keyword heuristic, not a compliance certification. The risk index is not a probability.</div>
                </>
              )}



              {result.executive_summary && (
                <>
                  <div className="section-title">Executive Summary</div>
                  <p className="exec-summary">{result.executive_summary}</p>
                </>
              )}

              <div className="chips-row">
                <span className="mode-chip">Explanation mode · {result.explanation_mode}</span>
                <span className="mode-chip">Model · {result.model_version ?? "unknown"}</span>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
      </div>
    </div>
  );
}