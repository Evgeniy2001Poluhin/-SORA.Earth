import { usableExplanation } from "../forestExplanation";
import { api, apiStream, postCalculation, IncompleteResponseError } from '../client';
import { session, SessionChangedError } from '@/lib/session';
import type { ExplainResponse } from '../types';

export interface CopilotShapValue { feature: string; shap_value: number; }
/** The project inputs `/predict/explain` takes (app/schemas.py ProjectInput, by alias).
 *  Narrower than EvaluateRequest on purpose: that type also demands a country and a
 *  project name, which the copilot form does not have, and this page does not invent them. */
export interface ShapInputs { budget_usd: number; co2_reduction_tons_per_year: number; social_impact_score: number; project_duration_months: number; }
export interface CopilotRequest { probability: number; features: Record<string, number>; shap_values?: CopilotShapValue[]; project?: Record<string, unknown>; model_version?: string; session_id?: string; }
export interface CopilotDriver { feature: string; feature_label: string; shap_value?: number; direction?: string; note?: string; }
export interface CopilotSource { id: string; title: string; category: string; score: number; excerpt: string; }
export interface CopilotPiiFinding { type: string; text: string; start: number; end: number; confidence: number; }
export interface CopilotBiasFinding { pattern: string; match: string; note: string; }
export interface CopilotCompliance { passed: boolean; pii_findings: CopilotPiiFinding[]; bias_findings: CopilotBiasFinding[]; policy_violations: CopilotBiasFinding[]; redacted_text: string; risk_score: number; engine: string; }
export interface CopilotResponse { verdict: { label: string; level: string }; probability: number; confidence: string; key_drivers: { positive: CopilotDriver[]; negative: CopilotDriver[] }; risks: string[]; recommendation: string; model_version: string; explanation_mode: string; executive_summary?: string; sources?: CopilotSource[]; rag_query?: string; compliance?: CopilotCompliance; session_id?: string; }
export type CopilotStreamEvent =
  | { type: 'meta'; probability: number; rag_query: string; session_id?: string }
  | { type: 'section'; name: 'executive_summary' | 'recommendation' }
  | { type: 'token'; value: string }
  | { type: 'done'; sources: CopilotSource[]; compliance: CopilotCompliance };
export interface CopilotHealth { ok: boolean; llm_enabled: boolean; explanation_mode: string; supported_features: string[]; }
export interface CopilotSessionSummary { id: string; title: string; created_at: number; updated_at: number; }
export interface CopilotSessionMessage { id: string; role: 'user' | 'assistant'; content: string; citations: string[]; created_at: number; }
export interface CopilotSessionFull extends CopilotSessionSummary { messages: CopilotSessionMessage[]; }
/** Forward only a complete explanation of the model's own estimate. */
export function shapValuesFromExplain(answer: ExplainResponse): CopilotShapValue[] {
  if (!usableExplanation(answer)) {
    throw new Error("The feature contributions could not be verified against the model estimate.");
  }
  return answer.explanation.map(({ feature, shap_value }) => ({ feature, shap_value }));
}

function present(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function complete(value: unknown): asserts value {
  if (!value) throw new IncompleteResponseError("Incomplete Copilot answer");
}

function checkEvidence(sources: CopilotSource[], screen: CopilotCompliance) {
  complete(Array.isArray(sources) && sources.every(s => s && present(s.id) && present(s.title) &&
    present(s.category) && typeof s.excerpt === "string" && Number.isFinite(s.score)));
  complete(screen && typeof screen.redacted_text === "string" && Number.isFinite(screen.risk_score) &&
    screen.risk_score >= 0 && screen.risk_score <= 1 &&
    [screen.pii_findings, screen.bias_findings, screen.policy_violations].every(Array.isArray));
}

function checkResult(r: CopilotResponse, request: CopilotRequest) {
  complete(r && r.probability === request.probability && present(r.verdict?.label) && present(r.verdict.level) &&
    present(r.confidence) && present(r.explanation_mode) && present(r.recommendation) &&
    (r.executive_summary === undefined || typeof r.executive_summary === "string") &&
    (r.session_id === undefined || present(r.session_id)) &&
    (!request.session_id || !r.session_id || request.session_id === r.session_id) &&
    Array.isArray(r.risks) && r.risks.every(present));
  const seen = new Set<string>();
  for (const sign of ["positive", "negative"] as const) {
    const rows = r.key_drivers?.[sign];
    complete(Array.isArray(rows));
    for (const driver of rows) {
      complete(driver && present(driver.feature) && present(driver.feature_label) && !seen.has(driver.feature));
      seen.add(driver.feature);
      const effect = request.shap_values?.find(x => x.feature === driver.feature)?.shap_value;
      complete(typeof effect === "number" && (sign === "positive" ? effect > 0 : effect < 0) &&
        Number.isFinite(driver.shap_value) && Math.abs(driver.shap_value! - effect) <= 0.0000500001);
    }
  }
  complete(r.sources && r.compliance);
  checkEvidence(r.sources, r.compliance);
  return r;
}

export const copilotApi = {
  /** The model's own attributions for these inputs (the endpoint the Explain page uses). */
  shapFor: (b: ShapInputs, signal?: AbortSignal) => postCalculation<ExplainResponse>('/predict/explain', b, signal),
  explain: async (b: CopilotRequest) => checkResult(await postCalculation<CopilotResponse>('/copilot/explain', b), b),
  health: () => api<CopilotHealth>('/copilot/health'),
  listSessions: () => api<{ sessions: CopilotSessionSummary[] }>('/copilot/sessions'),
  getSession: (id: string) => api<CopilotSessionFull>('/copilot/sessions/' + encodeURIComponent(id)),
  deleteSession: (id: string) => api<{ deleted: boolean; id: string }>('/copilot/sessions/' + encodeURIComponent(id), { method: 'DELETE' }),
  async *explainStream(b: CopilotRequest, opts?: { signal?: AbortSignal; speed?: 'fast' | 'normal' | 'slow' }): AsyncGenerator<CopilotStreamEvent, void, unknown> {
    // Through the shared transport: the stream carries the session's Bearer, so
    // the server can refuse a role it does not serve (a specialist gets 403),
    // and it is aborted when the session ends.
    const qs = opts?.speed ? ('?speed=' + encodeURIComponent(opts.speed)) : '';
    const { res, epoch } = await apiStream('/copilot/explain/stream' + qs, {
      method: 'POST',
      body: JSON.stringify(b), cache: 'no-store',
      signal: opts?.signal,
    });
    if (!res.body || res.status !== 200 || res.headers.has("Content-Range") ||
        res.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase() !== "text/event-stream") {
      void res.body?.cancel().catch(() => undefined);
      throw new IncompleteResponseError("Invalid Copilot stream");
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8", {fatal:true});
    let buf = "";
    let started = false;
    let hasText = false;
    let terminal: Extract<CopilotStreamEvent, {type:"done"}> | undefined;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (!session.isCurrent(epoch)) throw new SessionChangedError();
        opts?.signal?.throwIfAborted();
        buf += decoder.decode(value, {stream:!done});
        const chunks = buf.split(/\r?\n\r?\n/);
        buf = chunks.pop() ?? "";
        for (const chunk of chunks) {
          const line = chunk.trim();
          if (!line || line.startsWith(":")) continue;
          complete(!terminal && line.startsWith("data:"));
          const event: CopilotStreamEvent = JSON.parse(line.slice(5));
          if (!session.isCurrent(epoch)) throw new SessionChangedError();
          opts?.signal?.throwIfAborted();
          if (event.type === "meta") {
            complete(!started && event.probability === b.probability &&
              (event.session_id == null || present(event.session_id)) &&
              (!b.session_id || !event.session_id || event.session_id === b.session_id));
            started = true;
          } else {
            complete(started);
            if (event.type === "done") {
              complete(hasText);
              checkEvidence(event.sources, event.compliance);
              terminal = event;
              continue;
            }
            if (event.type === "token") {
              complete(typeof event.value === "string");
              hasText ||= present(event.value);
            } else {
              complete(event.type === "section" &&
                (event.name === "executive_summary" || event.name === "recommendation"));
            }
          }
          yield event;
        }
        if (done) break;
      }
      // Only publish once EOF confirms no trailing, malformed or duplicate events.
      complete(terminal && !buf.trim());
      yield terminal;
    } finally {
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  },
};
