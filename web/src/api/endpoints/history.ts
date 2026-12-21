import { api, ApiError, apiStream, hasDownloadHeaders, IncompleteResponseError, ReadTimeoutError, withReadDeadline } from "../client";
import { session } from "@/lib/session";
import { isEsgScore } from "@/lib/format";
import { isUtcTimestamp } from "@/lib/formatSavedAt";
import { isMock } from "../mock";

/**
 * One evaluation as /history shows it (app/schemas.py EvaluationView). Only
 * `id` is guaranteed; every other column is nullable and is rendered as
 * unknown, never as a default. `owner_user_id` and `data_scope` appear only on
 * an administrator's view.
 */
export type HistoryItem = {
  id: number;
  name: string | null;
  budget: number | null;
  co2_reduction: number | null;
  social_impact: number | null;
  duration_months: number | null;
  total_score: number | null;
  environment_score: number | null;
  social_score: number | null;
  economic_score: number | null;
  success_probability: number | null;
  recommendation: string | null;
  risk_advice_conflict?: boolean;
  risk_level: string | null;
  region: string | null;
  lat: number | null;
  lon: number | null;
  created_at: string | null;
  saved_at_utc?: string | null;
  calculation_provenance?: CalculationProvenance | null;
  source_evaluation_id?: number | null;
  variant_of_evaluation_id?: number | null;
  owner_user_id?: string | null;
  data_scope?: string | null;
};

/** Navigation follows the live pointer only when it agrees with the recorded relation. */
export function linkedOriginalId(item: HistoryItem): number | null {
  const source = item.source_evaluation_id;
  const marker = item.calculation_provenance?.variant_of;
  if (marker != null && marker.evaluation_id !== source) return null;
  return typeof source === "number" && Number.isSafeInteger(source) && source > 0
    && source !== item.id && source === item.variant_of_evaluation_id ? source : null;
}

export type ProvenanceValue = {
  name: string;
  value: unknown;
  unit?: string | null;
  source?: string | null;
  series?: string | null;
  period?: string | number | null;
  retrieved_at?: string | null;
  status?: "known" | "unknown" | string;
};

export function repeatedNames(items?: ProvenanceValue[] | null) {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  if (!Array.isArray(items)) return repeated;
  for (const item of items) {
    if (typeof item?.name !== "string" || !item.name.trim()) continue;
    const name = item.name.trim();
    if (seen.has(name)) repeated.add(name);
    seen.add(name);
  }
  return repeated;
}

export type CalculationProvenance = {
  schema_version: number;
  variant_of?: { evaluation_id: number };
  methodology: {
    id: string;
    calculation_kind: string;
    weights: Record<string, number>;
  };
  location: { country?: string | null; region?: string | null; benchmark_country?: string | null };
  inputs: ProvenanceValue[];
  calculation_values: ProvenanceValue[];
  model: { status: string; identity?: string | null; role?: string | null };
  response_context?: { used_in_score: false; values: unknown };
};
type ComparisonInput = { label: string; original: string; variant: string };
export type SavedComparison = {
  original: HistoryItem;
  variant: HistoryItem;
  note: string | null;
  can_edit_note: boolean;
  evidence: {
    method_status: "matching" | "different" | "unavailable";
    scores: Array<ComparisonInput & { change: string | null }>;
    changes: ComparisonInput[];
    excluded_inputs?: string[];
    reference_changes?: ComparisonInput[];
    review_points: string[];
  };
};
export const COMPARISON_NOTE_LIMIT = 240;

function hasComparisonCells(row: ComparisonInput): boolean {
  return typeof row?.label === "string" && typeof row.original === "string" && typeof row.variant === "string";
}

const SCORE_COLUMNS = [
  ["Total ESG index", "total_score"],
  ["Environment", "environment_score"],
  ["Social", "social_score"],
  ["Economic", "economic_score"],
] as const;

// Compare against the stored numbers, never the rounded cells. The server
// formats each cell and the independently computed delta to two decimals.
// Allow half of the last place plus floating-point error on a 100-point scale.
const SCORE_ROUNDING_TOLERANCE = 0.005 + 100 * Number.EPSILON;

function matchesScore(text: string, value: number | null): boolean {
  if (value == null) return text === "Not recorded";
  if (!isEsgScore(value)) return text === "Invalid score";
  return /^\d{1,3}\.\d{2}$/.test(text) && Math.abs(Number(text) - value) <= SCORE_ROUNDING_TOLERANCE;
}

// Mirror evaluation_comparison._method_key for the saved v1 snapshot.
// Never supply today's methodology or weights for an older assessment.
function recordedMethod(row: HistoryItem) {
  const snapshot = row.calculation_provenance;
  const method = snapshot?.methodology;
  if (snapshot?.schema_version !== 1 || typeof method?.id !== "string" || !method.id.trim()
      || typeof method.calculation_kind !== "string" || !method.calculation_kind.trim()) return null;
  const { weights } = method;
  if (!weights || typeof weights !== "object" || Array.isArray(weights)
      || !["environment", "social", "economic"].every(key => Object.hasOwn(weights, key))
      || !Object.values(weights).every(Number.isFinite)) return null;
  return method;
}

function sameRecordedMethod(original: HistoryItem, variant: HistoryItem): boolean {
  const a = recordedMethod(original), b = recordedMethod(variant);
  if (!a || !b || a.id !== b.id || a.calculation_kind !== b.calculation_kind) return false;
  const keys = Object.keys(a.weights);
  return keys.length === Object.keys(b.weights).length
    && keys.every(key => Object.hasOwn(b.weights, key) && a.weights[key] === b.weights[key]);
}

// Comparison rows carry display labels. Match the two non-literal aliases
// from evaluation_comparison._input_label and normalize CO₂ to CO2.
function inputLabelKey(value: string) {
  const key = value.normalize("NFKC").trim().toLowerCase().replace(/[_\s]+/gu, " ");
  if (key === "duration months") return "duration";
  if (key === "hdi") return "human development index";
  return key;
}

// Older servers can omit the exclusion list only when no input is ambiguous.
function exclusionsMatch({ evidence, original, variant }: SavedComparison) {
  const { excluded_inputs: excluded = [] } = evidence;
  if (!Array.isArray(excluded)) return false;
  const repeated = new Set([
    ...repeatedNames(original.calculation_provenance?.inputs),
    ...repeatedNames(variant.calculation_provenance?.inputs),
  ]);
  if (excluded.length !== repeated.size || !excluded.every(name => repeated.delete(name))) return false;
  if (!excluded.length) return true;
  const labels = new Set(excluded.map(inputLabelKey));
  return !evidence.changes.some(row => labels.has(inputLabelKey(row.label)));
}

// The summary uses the first score as the total. Never substitute a component
// or present a delta that the recorded methodologies cannot support.
function validEvidence(pair: SavedComparison): boolean {
  const { evidence, original, variant } = pair;
  if (!evidence) return false;
  const { method_status, scores, changes, reference_changes, review_points } = evidence;
  return ["matching", "different", "unavailable"].includes(method_status)
    && (method_status !== "matching" || sameRecordedMethod(original, variant))
    && Array.isArray(scores) && scores[0]?.label === "Total ESG index"
    && scores.every((row, index) => {
      const column = SCORE_COLUMNS[index];
      if (!column || !hasComparisonCells(row) || row.label !== column[0]) return false;
      const before = original[column[1]], after = variant[column[1]];
      if (!matchesScore(row.original, before) || !matchesScore(row.variant, after)) return false;
      if (row.change === null) return true;
      return method_status === "matching" && isEsgScore(before) && isEsgScore(after)
        && typeof row.change === "string" && /^[+-]?\d{1,3}\.\d{2}$/.test(row.change)
        && Math.abs(Number(row.change) - (after - before)) <= SCORE_ROUNDING_TOLERANCE;
    })
    && Array.isArray(changes) && changes.every(hasComparisonCells)
    && exclusionsMatch(pair)
    && (reference_changes === undefined || (Array.isArray(reference_changes) && reference_changes.every(hasComparisonCells)))
    && Array.isArray(review_points) && review_points.every(point => typeof point === "string");
}

// Only check fields used by the comparison. Historical records can lack
// provenance, model identity and a confirmed UTC timestamp.
function validComparison(pair: SavedComparison | null, id: number): boolean {
  if (pair?.variant?.id !== id) return false;
  const source = linkedOriginalId(pair.variant);
  if (source === null || pair.original?.id !== source) return false;
  return [pair.original, pair.variant].every(row =>
    [row.name, row.created_at, row.saved_at_utc, row.calculation_provenance?.methodology?.id]
      .every(value => value == null || typeof value === "string"))
    && (pair.note === null || typeof pair.note === "string")
    && typeof pair.can_edit_note === "boolean"
    && validEvidence(pair);
}

export type HistoryPage = { items: HistoryItem[]; total: number; limit: number; offset: number };
export type HistoryParams = { region?: string; risk_level?: "LOW" | "MED" | "HIGH"; date_from?: string; date_to?: string; min_score?: number; max_score?: number; limit?: number; offset?: number };

const delay = <T,>(v: T, ms = 250) => new Promise<T>((r) => setTimeout(() => r(v), ms));
const REGIONS = ["Europe", "North America", "Asia", "South America", "Africa", "Oceania"];
const ITEMS: HistoryItem[] = Array.from({ length: 546 }, (_, i) => {
  const score = 45 + Math.random() * 45; const rl = score > 75 ? "LOW" : score > 60 ? "MED" : "HIGH";
  const d = new Date(Date.now() - i * 86400000 * 0.5);
  return { id: i + 1, name: ["Solar Farm", "Wind", "Reforest", "Water", "EV"][i % 5],
    budget: 80000 + Math.floor(Math.random() * 400000), co2_reduction: 60 + Math.floor(Math.random() * 300),
    social_impact: 5 + Math.floor(Math.random() * 5), duration_months: 12 + Math.floor(Math.random() * 36),
    total_score: +score.toFixed(1), environment_score: +(score + Math.random() * 8 - 4).toFixed(1),
    social_score: +(score + Math.random() * 10 - 5).toFixed(1), economic_score: +(score + Math.random() * 8 - 4).toFixed(1),
    success_probability: +(60 + score * 0.35).toFixed(1), recommendation: null, risk_level: rl,
    region: REGIONS[i % 6], lat: 50 + Math.random() * 15, lon: Math.random() * 30 - 5, created_at: d.toISOString(), saved_at_utc: d.toISOString() };
});

/** Reads of project rows are private: never from, or into, the HTTP cache. */
const PRIVATE: RequestInit = { cache: "no-store" };

export class IncompleteHistoryError extends IncompleteResponseError {
  constructor(reason?: "filters") {
    super(reason === "filters"
      ? "Some evaluations do not match the selected filters. Retry or reset the filters."
      : "History response is incomplete or unreadable.");
    this.name = "IncompleteHistoryError";
  }
}

/** A user-requested retry of a read cannot create a second record.
 * Permission and request errors instead require login or changed inputs. */
export function canRetryHistoryRead(error: unknown): boolean {
  return error instanceof IncompleteHistoryError || error instanceof ReadTimeoutError || error instanceof TypeError ||
    (error instanceof ApiError && (error.status === 408 || error.status >= 500));
}

// Validate the record before React renders it or offers to reuse its inputs.
// Legacy rows may omit fields. Scores and probabilities retain their own
// explicit invalid/missing labels and ID checks remain specific to each view.
function validRecordedFields(row: HistoryItem): boolean {
  if (!row || typeof row !== "object" || Array.isArray(row)) return false;
  const { duration_months: months, variant_of_evaluation_id: original } = row;
  return [row.name, row.region, row.risk_level, row.created_at, row.saved_at_utc]
    .every(value => value == null || typeof value === "string")
    && [row.budget, row.co2_reduction, row.social_impact]
      .every(value => value == null || Number.isFinite(value))
    && (months == null || (Number.isSafeInteger(months) && months > 0))
    && (original == null || (Number.isSafeInteger(original) && original > 0 && original !== row.id))
    && (row.risk_advice_conflict == null || typeof row.risk_advice_conflict === "boolean");
}

// The history calendar selects whole UTC days. Keep microseconds intact at
// midnight, and never infer a timezone for an older record from created_at.
// Exact timestamp bounds (with optional offsets) are handled by the API.
function matchesHistoryFilters(row: HistoryItem, p: HistoryParams): boolean {
  if (p.region && !row.region?.toLowerCase().includes(p.region.toLowerCase())) return false;
  if (p.risk_level) {
    const risk = row.risk_level?.toUpperCase();
    if (risk !== p.risk_level && !(p.risk_level === "MED" && risk === "MEDIUM")) return false;
  }
  if (p.date_from || p.date_to) {
    if (!isUtcTimestamp(row.saved_at_utc)) return false;
    const day = row.saved_at_utc.slice(0, 10);
    if (p.date_from?.length === 10 && day < p.date_from) return false;
    if (p.date_to?.length === 10 && day > p.date_to) return false;
  }
  return true;
}

// Even a well-formed partial response can carry the expected ID or note.
// Only a complete response may enter the cache or confirm a write.
async function historyJson<T>(path: string, init: RequestInit): Promise<T> {
  const { res, epoch } = await apiStream(path, { ...init, ...PRIVATE });
  if (res.status !== 200 || res.headers.has("Content-Range")) {
    void res.body?.cancel().catch(() => undefined);
    throw new IncompleteHistoryError();
  }
  const data = await res.json().catch(error => {
    session.assertCurrent(epoch);
    if (error instanceof SyntaxError) throw new IncompleteHistoryError();
    throw error;
  });
  session.assertCurrent(epoch);
  return data;
}

const CSV_HEADER = "ID,Name,Budget,CO2 Reduction,Social Impact,Duration (months),ESG Score,Environment,Social,Economic,Success Probability,Risk Level,Region,Date,Saved at (UTC)";

// Budget through Success Probability are numeric. Historical rows can
// contain nulls, written as empty cells. Validate without rewriting bytes.
function verifyNumber(column: number, raw: string) {
  if (!raw) return;
  const value = Number(raw);
  if (!/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw)
      || !Number.isFinite(value)
      || (column === 5 && !Number.isSafeInteger(value))
      || (column >= 6 && !isEsgScore(value))) {
    throw new IncompleteHistoryError();
  }
}

// Check the writer's logical records, not physical lines. Names can contain
// commas, doubled quotes and newlines. Keep only IDs and one decoded chunk.
async function verifyCsv(file: Blob, epoch: number, signal?: AbortSignal) {
  const columns = CSV_HEADER.split(",").length;
  const ids = new Set<number>();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunkSize = 64 * 1024;
  let column = 0;
  let id = "";
  let numeric = "";
  function appendDigitOrSymbol(ch: string) {
    // The writer uses Python float repr or an integer, even for exponents.
    if (numeric.length >= 32) throw new IncompleteHistoryError();
    numeric += ch;
  }
  let state: "start" | "plain" | "quoted" | "closed" | "cr" = "start";
  for (let offset = 0; offset < file.size; offset += chunkSize) {
    const end = offset + chunkSize;
    const bytes = await file.slice(offset, end).arrayBuffer();
    session.assertCurrent(epoch);
    signal?.throwIfAborted();
    let chunk: string;
    try {
      chunk = decoder.decode(bytes, { stream: end < file.size });
    } catch {
      throw new IncompleteHistoryError();
    }
    if (offset === 0) {
      // TextDecoder removes the optional BOM. The fixed header fits in one chunk.
      const newline = chunk.indexOf("\n");
      const header = chunk.slice(0, newline);
      if (newline < 0 || (header !== CSV_HEADER && header !== CSV_HEADER + "\r")) throw new IncompleteHistoryError();
      chunk = chunk.slice(newline + 1);
    }
    for (const ch of chunk) {
      const isNumeric = column >= 2 && column <= 10;
      if (state === "quoted") {
        if (ch === '"') state = "closed";
        else if (isNumeric) appendDigitOrSymbol(ch);
        continue;
      }
      if (state === "cr" && ch !== "\n") throw new IncompleteHistoryError();
      if (ch === "\r") {
        state = "cr";
      } else if (ch === "\n") {
        if (column !== columns - 1) throw new IncompleteHistoryError();
        column = 0;
        state = "start";
      } else if (ch === ",") {
        if (column === 0) {
          const key = Number(id);
          if (!Number.isSafeInteger(key) || key < 1 || ids.has(key)) throw new IncompleteHistoryError();
          ids.add(key);
          id = "";
        } else if (isNumeric) {
          verifyNumber(column, numeric);
          numeric = "";
        }
        if (++column >= columns) throw new IncompleteHistoryError();
        state = "start";
      } else if (ch === '"') {
        // A second quote after a closing quote is an escaped quote.
        if (column === 0 || state === "plain" || (state === "closed" && isNumeric)) throw new IncompleteHistoryError();
        state = "quoted";
      } else {
        if (state === "closed") throw new IncompleteHistoryError();
        if (column === 0) {
          if (ch < "0" || ch > "9" || id.length >= 16) throw new IncompleteHistoryError();
          id += ch;
        } else if (isNumeric) appendDigitOrSymbol(ch);
        state = "plain";
      }
    }
  }
  if (state !== "start" || column !== 0 || !file.size) throw new IncompleteHistoryError();
}

async function readHistoryCsv(signal?: AbortSignal): Promise<Blob> {
  const { res, epoch } = await apiStream("/export/csv", { ...PRIVATE, signal });
  const expectedBytes = res.headers.get("X-Sora-CSV-Bytes");
  if (!hasDownloadHeaders(res, "text/csv") || !expectedBytes) {
    void res.body?.cancel().catch(() => undefined);
    throw new IncompleteHistoryError();
  }
  const file = await res.blob();
  session.assertCurrent(epoch);
  // A transfer can end exactly at a row boundary. Compare the decoded bytes
  // with the server's UTF-8 size, since Content-Length may count gzip bytes.
  if (expectedBytes !== String(file.size)) throw new IncompleteHistoryError();
  await verifyCsv(file, epoch, signal);
  session.assertCurrent(epoch);
  return file;
}

export class UnconfirmedConclusion extends Error {}

export const historyApi = {
  async comparison(id: number, signal?: AbortSignal): Promise<SavedComparison | null> {
    if (isMock || !Number.isSafeInteger(id) || id <= 0) return null;
    const data = await withReadDeadline(signal, "Loading the saved comparison timed out.", request =>
      historyJson<SavedComparison | null>("/history/" + id + "/comparison", { signal: request }));
    return validComparison(data, id) ? data : null;
  },
  async saveComparisonNote(id: number, note: string | null, previousNote: string | null) {
    // A write can commit even if the acknowledgement is lost. Never replace
    // the editor's draft with an unchecked response or infer deletion from {}.
    try {
      const data = await withReadDeadline(undefined, "Conclusion confirmation timed out.", signal =>
        historyJson<{ note?: unknown } | null>("/history/" + id + "/comparison-note", {
          method: "PUT", body: JSON.stringify({ note, previous_note: previousNote }), signal,
        }));
      if (data?.note !== note) throw new UnconfirmedConclusion();
      return { note };
    } catch (error) {
      // An intermediary may fail after the database has committed the note.
      if (error instanceof IncompleteHistoryError || error instanceof ReadTimeoutError || error instanceof TypeError ||
          (error instanceof ApiError && (error.status === 408 || error.status >= 500))) {
        throw new UnconfirmedConclusion();
      }
      throw error;
    }
  },
  async list(p: HistoryParams = {}, opts: { signal?: AbortSignal } = {}) {
    if (!isMock) {
      const q = new URLSearchParams();
      Object.entries(p).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== "") q.set(k, String(v)); });
      const path = "/history" + (q.toString() ? "?" + q : "");
      const page = await withReadDeadline(opts.signal, "History timed out.", signal =>
        historyJson<HistoryPage>(path, { signal }));
      // get_history echoes both parameters. A stale page or a short result
      // cannot support the displayed count, page average or destinations.
      const { offset = 0, limit = 50 } = p;
      if (!Number.isSafeInteger(page?.total) || page.total < 0 ||
          page.offset !== offset || page.limit !== limit ||
          (offset > 0 && offset >= page.total) || !Array.isArray(page.items) ||
          page.items.length !== Math.min(limit, page.total - offset) ||
          !page.items.every(validRecordedFields)) {
        throw new IncompleteHistoryError();
      }
      if (!page.items.every(row => matchesHistoryFilters(row, p))) {
        throw new IncompleteHistoryError("filters");
      }
      return page;
    }
    let f = ITEMS.filter(row => matchesHistoryFilters(row, p));
    if (p.min_score) f = f.filter((x) => (x.total_score ?? -1) >= p.min_score!);
    if (p.max_score) f = f.filter((x) => (x.total_score ?? 101) <= p.max_score!);
    const off = p.offset || 0, lim = p.limit || 20;
    return delay({ items: f.slice(off, off + lim), total: f.length, limit: lim, offset: off });
  },
  async getById(id: number, opts: { signal?: AbortSignal } = {}): Promise<HistoryItem> {
    if (!isMock) {
      const row = await withReadDeadline(opts.signal, "Loading the saved evaluation timed out.", signal =>
        historyJson<HistoryItem>("/history/" + id, { signal }));
      if (!validRecordedFields(row)) throw new IncompleteHistoryError();
      return row;
    }
    const found = ITEMS.find((x) => x.id === id);
    return found ? delay(found) : Promise.reject(new Error("API 404: Evaluation not found"));
  },
  /** Every evaluation the caller may read, whatever the page's filters (app/api/evaluate.py export_csv). */
  exportCsv: (opts: { signal?: AbortSignal } = {}) =>
    isMock
      ? delay(new Blob([CSV_HEADER + "\r\n"], { type: "text/csv" }))
      : readHistoryCsv(opts.signal),
  remove: (id: number) => isMock ? delay({ status: "deleted" }) : api<{ status: string }>("/history/" + id, { method: "DELETE" }),
  clear: () => isMock ? delay({ status: "cleared" }) : api<{ status: string }>("/history", { method: "DELETE" }),
};
