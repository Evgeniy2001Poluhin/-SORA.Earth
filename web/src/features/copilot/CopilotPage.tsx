import { ApiError, IncompleteResponseError } from "@/api/client";
import { immediateCalculationOptions, OfflineCalculationError } from "@/app/queryClient";
import { PROJECT_NUMBERS, projectNumberError } from "@/lib/projectNumbers";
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
}

type PresetKey = "HIGH" | "MODERATE" | "LOW";

// social_impact is on the API scale, 0-10 (app/scales.py). These are the same
// projects the 0-100 model-scale values described: 85 -> 8.5, 60 -> 6, 30 -> 3.
const PRESETS: Record<PresetKey, FormValues> = {
  HIGH:     { probability: 0.87, budget: 2000000, co2_reduction: 8000, social_impact: 8.5, duration_months: 18 },
  MODERATE: { probability: 0.55, budget: 1500000, co2_reduction: 3000, social_impact: 6, duration_months: 24 },
  LOW:      { probability: 0.22, budget: 5000000, co2_reduction: 800,  social_impact: 3, duration_months: 36 },
};

const inputs = [
  ["budget", "Budget (USD)", "budget_usd"],
  ["co2_reduction", "CO2 reduction (t/yr)", "co2_reduction_tons_per_year"],
  ["social_impact", "Social impact (0–10)", "social_impact_score"],
  ["duration_months", "Duration (months)", "project_duration_months"],
] as const;

// Same units as make_features. Never trust an independently entered ratio.
const intensity = (tons: number, budget: number) => tons / budget * 1000;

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
      co2_per_dollar: intensity(v.co2_reduction, v.budget),
    },
    shap_values,
  };
}

function failureText(e: unknown): string {
  if (e instanceof OfflineCalculationError) return "You are offline. Reconnect and request an explanation again.";
  if (e instanceof IncompleteResponseError || e instanceof SyntaxError) return "The response was incomplete or inconsistent. Check the inputs and request a new explanation.";
  if (e instanceof ExplainUnavailableError) return e.message;
  if (e instanceof ApiError && e.status === 401) return "Sign in again to continue.";
  if (e instanceof ApiError && e.status === 403) return "This action is unavailable for your role.";
  if (e instanceof ApiError && e.status === 422) return "Check the project inputs and try again.";
  return "The assistant is unavailable. Try again later.";
}

export function CopilotPage() {
  const user = useAuth(s => s.user);
  const epoch = useAuth(s => s.epoch);
  // Drop form, pending answers and selected chat even if the surrounding
  // application keeps this page mounted across a change of identity.
  const scope = [epoch, user?.user_id ?? "guest", user?.role].join("/");
  return <CopilotWorkspace key={scope} signedIn={Boolean(user)} />;
}

function CopilotWorkspace({ signedIn }: { signedIn: boolean }) {
  const { register, handleSubmit, reset, control, formState: {errors} } = useForm<FormValues>({ defaultValues: PRESETS.HIGH });
  const [result, setResult] = useState<ShownResult | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  // What had arrived when the user pressed Stop; null unless a stream was stopped.
  const [stoppedText, setStoppedText] = useState<string | null>(null);
  const [activePreset, setActivePreset] = useState<PresetKey | null>("HIGH");
  // useWatch rather than watch(): the value is only read to render a label, and
  // watch() returns a new function result on every render, which the React
  // Compiler cannot memoize.
  const probability = useWatch({ control, name: "probability" });
  const [co2, budget] = useWatch({control, name:["co2_reduction", "budget"]});
  const validRatio = !projectNumberError("co2_reduction_tons_per_year", co2) && !projectNumberError("budget_usd", budget);
  const [streamMode, setStreamMode] = useState(false);
  const [streamingText, setStreamingText] = useState("");
  const [streaming, setStreaming] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null);
  const [deletingChat, setDeletingChat] = useState(false);
  const [loadingChat, setLoadingChat] = useState(false);
  const [edited, setEdited] = useState(false);
  const clearAnswer = useCallback(() => {
    setFailure(null);
    setResult(null);
    setStoppedText(null);
    setStreamingText("");
    setEdited(false);
  }, []);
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
    clearAnswer();
    setCurrentSessionId(null);
    setLoadingChat(true);
    try {
      const s = await copilotApi.getSession(id);
      if (!mounted.current) return;
      const lastAssistant = s?.messages?.at(-1);
      if (s.id !== id || lastAssistant?.role !== "assistant" || typeof lastAssistant.content !== "string" ||
          !lastAssistant.content.trim()) throw new Error();
      setCurrentSessionId(id);
      // Historical chats do not include the full form or a verified estimate.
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
    } catch (e: unknown) {
      if (isSessionEnded(e) || !mounted.current) return;
      setFailure("Could not read the last answer in this chat. Select a different chat or start a new one.");
    } finally {
      if (mounted.current) setLoadingChat(false);
    }
  }, [clearAnswer]);

  const newChat = useCallback(() => {
    setCurrentSessionId(null);
    clearAnswer();
    setActivePreset("HIGH");
    reset(PRESETS.HIGH);
  }, [reset, clearAnswer]);

  const mut = useMutation({
    ...immediateCalculationOptions,
    mutationFn: async (v: FormValues) => {
      const epoch = session.epoch();
      const { effects, forestPercent } = await shapFor(v);
      session.assertCurrent(epoch);
      if (!mounted.current) throw new SessionChangedError();
      immediateCalculationOptions.onMutate();
      const body = requestFor(v, effects);
      if (currentSessionId) body.session_id = currentSessionId;
      const reply = await copilotApi.explain(body);
      if (signedIn !== Boolean(reply.session_id)) throw new IncompleteResponseError();
      return { ...fromExplain(reply), forestPercent };
    },

    onSuccess: (r) => { if (!mounted.current) return; setResult(r); if (r.session_id) setCurrentSessionId(r.session_id); setSidebarTick(t=>t+1); toast.success("Explanation generated"); },
    onError: (e: unknown) => {
      if (isSessionEnded(e) || !mounted.current) return;
      // The previous explanation was for other inputs; do not leave it on screen beside the error.
      setResult(null);
      setFailure(failureText(e));
      toast.error("Failed: " + failureText(e));
    },
  });

  const busy = mut.isPending || streaming || loadingChat || deletingChat;

  const runStream = async (v: FormValues) => {
    // One controller per stream: Stop aborts it, and the request carries its signal.
    const controller = new AbortController();
    abortRef.current = controller;
    setStreaming(true);
    let acc = "";
    let finished = false;
    const epoch = session.epoch();
    try {
      immediateCalculationOptions.onMutate();
      const { effects, forestPercent } = await shapFor(v, controller.signal);
      immediateCalculationOptions.onMutate();
      session.assertCurrent(epoch);
      controller.signal.throwIfAborted();
      const body = requestFor(v, effects);
      if (currentSessionId) body.session_id = currentSessionId;
      for await (const ev of copilotApi.explainStream(body, { signal: controller.signal })) {
        if (!mounted.current) return;
        controller.signal.throwIfAborted();
        if (ev.type === "meta") {
          if (signedIn !== Boolean(ev.session_id)) throw new IncompleteResponseError();
          if (ev.session_id) { setCurrentSessionId(ev.session_id); setSidebarTick(t=>t+1); }
        } else if (ev.type === "section" && acc.trim()) {
          acc = acc.trimEnd() + "\n\n";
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
      } else if (!finished) {
        throw new Error("Incomplete stream");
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

  function submit(v: FormValues, preset: PresetKey | null = null) {
    if (busy) return;
    clearAnswer();
    setActivePreset(preset);
    if (streamMode) void runStream(v);
    else mut.mutate(v);
  }

  const heuristic = result?.compliance ? heuristicScreen(result.compliance) : null;

  return (
    <div className="copilot-layout">
      {signedIn && <SessionsSidebar
        disabled={busy}
        onDeleting={setDeletingChat}
        currentId={currentSessionId}
        onDeleted={id => {
          if (currentSessionId === id) {
            clearAnswer();
            setCurrentSessionId(null);
          }
        }}
        onSelect={loadSession}
        onNew={newChat}
        refreshToken={sidebarTick}
      />}
      <div className="copilot-main">
    <div className="copilot-page">
      <div className="copilot-hero">
        <div className="eyebrow">AI Co-Pilot · Explainability Layer</div>
        <h1>Why this <em>prediction</em>?</h1>
        <p>Compare a scenario assumption with the experimental model estimate. Review what influenced the estimate and which evidence to check.</p>
        <p className="copilot-disclosure">
          {signedIn ? <><strong>Your chat history.</strong> New chats are saved to your account. Earlier chats without a verified owner are excluded.</>
            : <><strong>Guest session.</strong> Chats are not saved to history. Sign in to keep new chats.</>}
          {" "}Use only public or synthetic examples here.
        </p>
      </div>

      <div className="copilot-grid">
        <form className="copilot-form" noValidate onSubmit={handleSubmit(v => submit(v))}>
          <fieldset disabled={busy}>
            <legend>Project inputs</legend>
            <div className="preset-row">
              {PRESET_KEYS.map(k => (
                <button key={k} type="button" aria-pressed={activePreset === k}
                  className={"preset-btn" + (activePreset === k ? " active" : "")}
                  onClick={() => { reset(PRESETS[k]); submit(PRESETS[k], k); }}>
                  {k}
                </button>
              ))}
            </div>
            <div onChange={() => {
              const changed = Boolean(result || stoppedText !== null || edited);
              clearAnswer();
              setEdited(changed);
              setActivePreset(null);
            }}>
              <div className="row">
                <label htmlFor="cp-assumption">Probability ({fmt2(probability)})</label>
                <input id="cp-assumption" type="range" min={0} max={1} step={0.01} aria-describedby="cp-note"
                  {...register("probability", { valueAsNumber: true })} />
                <p id="cp-note">Your assumption for this scenario. Moving the slider does not change the model estimate.</p>
              </div>
              {inputs.map(([name, label, key]) => {
                const social = name === "social_impact";
                const error = errors[name]?.message;
                return <div key={name} className="row">
                  <label htmlFor={"cp-" + name}>{label}</label>
                  <input id={"cp-" + name} type="number" required aria-invalid={Boolean(error)}
                    aria-describedby={error ? "error-" + name : undefined}
                    {...(social ? {min:0, max:10, step:0.5} : PROJECT_NUMBERS[key])}
                    {...register(name, {
                      valueAsNumber: true,
                      validate: value => social
                        ? (value >= 0 && value <= 10 && Number.isInteger(value * 2)) || "Enter a value from 0 to 10 in steps of 0.5."
                        : projectNumberError(key, value) ?? true,
                    })} />
                  {error && <span className="cp-error" id={"error-" + name} role="alert">{error}</span>}
                </div>;
              })}
              <div className="cp-ratio"><span>Annual CO₂ reduction per USD 1,000</span>
                <strong>{validRatio ? intensity(co2, budget).toLocaleString("en-US", {maximumSignificantDigits:5}) + " t" : "—"}</strong>
              </div>
            </div>
            <label className="cp-stream">
              <input type="checkbox" checked={streamMode} onChange={(e)=>setStreamMode(e.target.checked)} />
              <span>Stream mode</span>
            </label>
            <button className="btn-primary" type="submit">
              {streaming ? "Streaming..." : mut.isPending ? "Generating..." : streamMode ? "Stream AI Explanation" : "Generate AI Explanation"}
            </button>
          </fieldset>
          {streaming && <button className="copilot-stop-btn" type="button" onClick={() => abortRef.current?.abort()}>Stop</button>}
        </form>

        <div className="copilot-result">
          {failure && (
            <div className="copilot-failure" role="alert">
              <strong>No explanation was generated.</strong> {failure}
            </div>
          )}
          {streaming && (
            <div className="streaming-block" style={{padding:"20px",lineHeight:"1.6",fontSize:"14px"}}>
              <div className="section-title">Streaming · incomplete</div>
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
              <p role="status">{loadingChat ? "Loading chat…" : mut.isPending ? "Calculating…" : edited ? "Inputs changed" : "No explanation yet"}</p>
              {!busy && <p className="hint">{edited ? "Generate a new explanation for these inputs." : "Choose an example or enter your project inputs."}</p>}
            </div>
          )}
          {result && (
            <>
              <div className="result-head">
                <span className={"verdict-badge verdict-" + result.verdict.level}>
                  {result.verdict.label}
                </span>
                <span className="confidence-chip">Mode · {result.confidence === "unassessed" ? "Template" : result.confidence}</span>
              </div>

              {result.explanation_mode === "restored" && <p className="hint">Saved answer. The form still shows the current inputs. Verify any historical conclusions separately.</p>}
              <div className="cp-estimates">
                <div className="prob-display">
                  <div className="prob-value-label">Success probability (your assumption)</div>
                  {result.probability === null ? <span className="prob-value">unknown</span>
                    : <div><span className="prob-value">{(result.probability * 100).toFixed(0)}</span><span className="cp-percentage">%</span></div>}
                </div>
                {result.forestPercent !== undefined && <div className="prob-display">
                  <div className="prob-value-label">Experimental model estimate</div>
                  <div className="cp-model">{result.forestPercent.toFixed(2)}<span className="cp-percentage">%</span></div>
                </div>}
              </div>

              {result.forestPercent !== undefined && (
                <p className="hint">
                  SHAP explains the experimental model estimate of {result.forestPercent.toFixed(2)}%.
                  Your probability is a separate scenario assumption. The model uses an administrative
                  proxy for success and has no independent outcome validation.
                </p>
              )}

              {(result.key_drivers.positive.length > 0 || result.key_drivers.negative.length > 0) &&
                <p className="hint">A contribution of +0.01 adds one percentage point to the model estimate. This association does not establish a causal effect.</p>}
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
                  <div className="section-title risk">Checks before use</div>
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
                  <div className="section-title" style={{marginTop: 22}}>Related references</div>
                  <p className="hint">Matched by text similarity. These sources do not verify the outcome.</p>
                  {result.sources.map((s, i) => (
                    <div key={i} className="source-card" id={s.id.startsWith("doc_") ? s.id : undefined}>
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