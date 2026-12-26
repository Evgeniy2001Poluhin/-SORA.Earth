import { queryOptions } from "@tanstack/react-query";
import { apiStream, IncompleteResponseError, withReadDeadline } from "../client";
import { session } from "@/lib/session";
import type { EvaluateRequest, EvaluateResponse, ExplainResponse, CountriesMap, ShapFeature, EvaluateProjectRequest,
  MonteCarloResponse, EvaluateRankingResponse, SavedEvaluation, EvaluateRankingEntry, WhatIfResponse, WhatIfVariation, WhatIfRequest } from "../types";
import { mockEvaluate, isMock } from "../mock";

const delay = <T,>(v: T, ms = 350) => new Promise<T>(r => setTimeout(() => r(v), ms));

const COUNTRIES: CountriesMap = {
  Sweden:"Europe", Germany:"Europe", France:"Europe",
  Spain:"Europe", Norway:"Europe", Finland:"Europe",
  Canada:"North America", USA:"North America",
  Brazil:"South America", India:"Asia", Japan:"Asia",
  Kenya:"Africa", Australia:"Oceania",
};

const mockExplain = (b: EvaluateRequest): ExplainResponse => {
  const r = mockEvaluate(b);
  const feats: ShapFeature[] = [
    { feature:"co2_reduction", value:b.co2_reduction_tons_per_year, shap_value:0.084, direction:"positive", impact:"high" },
    { feature:"budget", value:b.budget_usd, shap_value:0.051, direction:"positive", impact:"medium" },
    { feature:"social_impact", value:b.social_impact_score, shap_value:0.048, direction:"positive", impact:"medium" },
    { feature:"duration_months", value:b.project_duration_months, shap_value:-0.023, direction:"negative", impact:"low" },
  ];
  return {
    prediction: r.total_score >= 60 ? 1 : 0,
    probability: r.success_probability,
    // Fractions, as /predict/explain answers; probability is in percent.
    base_value: 0.5,
    explanation: feats,
    all_features: feats.map(f => ({ name:f.feature, direction:f.direction, impact:f.impact, shap_value:f.shap_value, value:f.value })),
  };
};

const mockRanking = (b: EvaluateProjectRequest): EvaluateRankingResponse => {
  const r = mockEvaluate(b);
  const ranking: EvaluateRankingEntry[] = Object.entries(COUNTRIES).map(([country, region], i) => ({
    country, region,
    total_score: +(r.total_score - i * 1.4).toFixed(2),
    environment_score: r.environment_score,
    social_score: r.social_score,
    economic_score: r.economic_score,
    success_probability: r.success_probability,
    risk_level: r.risk_level,
  })).sort((a, b2) => (b2.total_score ?? 0) - (a.total_score ?? 0));
  return { count: ranking.length, ranking };
};

const mockMonteCarlo = (b: EvaluateProjectRequest & { n?: number }): MonteCarloResponse => {
  const { total_score } = mockEvaluate(b);
  const n = typeof b.n === "number" && Number.isInteger(b.n) ? Math.max(50, Math.min(b.n, 5000)) : 500;
  // A repeatable UI fixture within six points of the synthetic score.
  // Only the service runs the project's input perturbations.
  const scores = Array.from({ length: n }, (_, i) =>
    +Math.max(0, Math.min(100, total_score - 6 + 12 * i / (n - 1))).toFixed(2));
  const pct = (p: number) => {
    const k = (n - 1) * p / 100;
    const floor = Math.floor(k);
    return +(scores[floor] + (scores[Math.ceil(k)] - scores[floor]) * (k - floor)).toFixed(2);
  };
  const min = scores[0], max = scores[n - 1];
  const nbins = 20, width = Math.max((max - min) / nbins, 0.01);
  const counts = new Array<number>(nbins).fill(0);
  const edges = Array.from({ length: nbins + 1 }, (_, i) => +(min + i * width).toFixed(2));
  let bin = 0;
  for (const score of scores) {
    while (bin < nbins - 1 && score >= edges[bin + 1]) bin++;
    counts[bin]++;
  }
  const mean = scores.reduce((sum, score) => sum + score, 0) / n;
  const variance = scores.reduce((sum, score) => sum + (score - mean) ** 2, 0) / n;
  return {
    status: "ok", reason_code: null, requested: n, n, failed: 0,
    mean: +mean.toFixed(2), stdev: +Math.sqrt(variance).toFixed(2), min, max,
    p10: pct(10), p50: pct(50), p90: pct(90),
    histogram: { edges, counts },
  };
};

const mockWhatIf = (b: WhatIfRequest): WhatIfResponse => {
  const duration = b.duration_months ?? b.project_duration_months ?? 18;
  const base = mockEvaluate({
    project_name: b.project_name ?? "Project",
    country: b.region ?? b.country ?? "Sweden",
    budget_usd: b.budget,
    co2_reduction_tons_per_year: b.co2_reduction,
    social_impact_score: b.social_impact,
    project_duration_months: duration,
  });
  const vary = (new_value: number, score_change: number, prob_change: number): WhatIfVariation => ({
    new_value: Math.round(new_value),
    new_score: +(base.total_score + score_change).toFixed(2),
    score_change,
    new_probability: +(base.success_probability + prob_change).toFixed(2),
    prob_change,
  });
  return { base, variations: {
    budget: vary(b.budget * 1.2, 2.4, 0.03),
    co2_reduction: vary(b.co2_reduction * 1.5, 5.1, 0.07),
    social_impact: vary(b.social_impact + 2, 3.2, 0.04),
    duration_months: vary(Math.max(duration - 6, 1), -1.8, -0.02),
  }};
};

/**
 * The answer to a save that cannot be shown as saved: not 201, not saved=true,
 * or no usable id. The row may or may not exist -- the user is told to look.
 */
export class SaveNotConfirmedError extends Error {
  constructor(detail: string) {
    super("The save was not confirmed: " + detail);
    this.name = "SaveNotConfirmedError";
  }
}

/** Accept a save only on the full contract: 201, saved=true, a positive integer id. */
export function confirmSaved(status: number, body: unknown, expectedVariantOf?: number): SavedEvaluation {
  if (status !== 201) throw new SaveNotConfirmedError("answered " + status + ", not 201");
  const b = body as Partial<SavedEvaluation> | null;
  if (!b || typeof b !== "object" || b.saved !== true) throw new SaveNotConfirmedError("the answer does not say saved");
  const id = b.evaluation_id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) throw new SaveNotConfirmedError("the answer carries no evaluation id");
  // An independent save may omit the parent. A linked save must create
  // a distinct record, with the same parent everywhere it is recorded.
  const marker = b.calculation_provenance?.variant_of;
  if (id === expectedVariantOf || (b.variant_of_evaluation_id ?? undefined) !== expectedVariantOf ||
      (marker != null && (expectedVariantOf === undefined || marker.evaluation_id !== expectedVariantOf))) {
    throw new SaveNotConfirmedError("the original link was not confirmed; check your history before trying again");
  }
  return b as SavedEvaluation;
}

/** A calculation requested no save, but the reply suggests a possible write. */
export class UnexpectedSaveError extends Error {
  constructor() {
    super("Unexpected save information. Check your history before trying again.");
    this.name = "UnexpectedSaveError";
  }
}

// These synchronous calculations return a final result only on 200.
// In particular a 202 or 206 can still carry plausible project scores.
async function completedCalculation<T>(path: string, inputs: unknown, message: string, signal?: AbortSignal): Promise<T> {
  const { res, epoch } = await apiStream(path, {
    method: "POST", body: JSON.stringify(inputs), cache: "no-store", signal,
  });
  // Inspect the status first, even if a 201 has no readable body.
  if (res.status !== 200 || res.headers.has("Content-Range")) {
    void res.body?.cancel().catch(() => undefined);
    if (res.status === 201) throw new UnexpectedSaveError();
    throw new Error(message);
  }
  const data = await res.json();
  session.assertCurrent(epoch);
  return data;
}

// The world map covers more countries than the calculation service.
// A failed or partial catalogue cannot establish which countries are missing.
async function countries({ signal }: { signal?: AbortSignal } = {}): Promise<CountriesMap> {
  if (isMock) return delay(COUNTRIES, 100);
  return withReadDeadline(signal, "Country list timed out.", readCountries);
}

async function readCountries(signal: AbortSignal): Promise<CountriesMap> {
  const { res, epoch } = await apiStream("/countries", { signal, cache: "no-store" });
  const incomplete = new IncompleteResponseError("Could not verify the list of supported countries.");
  if (res.status !== 200 || res.headers.has("Content-Range")) {
    void res.body?.cancel().catch(() => undefined);
    throw incomplete;
  }
  const data = await res.json().catch(error => {
    session.assertCurrent(epoch);
    if (error instanceof SyntaxError) throw incomplete;
    throw error;
  });
  session.assertCurrent(epoch);
  if (!data || typeof data !== "object" || Array.isArray(data) || !Object.keys(data).length ||
      !Object.entries(data).every(([name, region]) =>
        name && name.trim() === name && !Object.hasOwn(Object.prototype, name) &&
        typeof region === "string" && region.trim())) throw incomplete;
  return data;
}

export const evaluationCountriesQuery = queryOptions({
  queryKey: ["countries"],
  queryFn: countries,
  retry: false,
  refetchOnReconnect: query => query.state.status !== "error",
});

let mockSavedId = 1000;

export const evaluateApi = {
  countries,
  /** Computes and writes nothing. */
  evaluate: async (b: EvaluateRequest, opts: { signal?: AbortSignal } = {}) => {
    if (isMock) return delay(mockEvaluate(b));
    // One deadline for the draft, each comparison side and each sweep point.
    const data = await withReadDeadline(opts.signal, "Calculation timed out.", signal =>
      completedCalculation<EvaluateResponse>("/evaluate", b, "Calculation not confirmed", signal));
    // Older answers omit both fields. Explicit save information must agree
    // with an unsaved calculation before a comparison or sweep can use it.
    if ((data?.saved !== undefined && data.saved !== false) || data?.evaluation_id != null) {
      throw new UnexpectedSaveError();
    }
    return data;
  },
  /** Computes again and saves under the signed-in account (specialist, admin). */
  save: async (b: EvaluateRequest, opts: { variantOf?: number } = {}): Promise<SavedEvaluation> => {
    const source = opts.variantOf;
    if (source !== undefined && (!Number.isSafeInteger(source) || source <= 0)) throw new RangeError("Invalid source evaluation id");
    if (isMock) return delay(confirmSaved(201, { ...mockEvaluate(b), saved: true, evaluation_id: ++mockSavedId, variant_of_evaluation_id: source ?? null }, source));
    const query = source === undefined ? "" : "&variant_of=" + source;
    // A client deadline stops waiting for the receipt. The server may already
    // have committed this single POST, so never retry or infer a missing row.
    return withReadDeadline(undefined, "Save confirmation timed out.", async signal => {
      const { res, epoch } = await apiStream("/evaluate?save=true" + query, {
        method: "POST", body: JSON.stringify(b), cache: "no-store", signal,
      });
      if (res.headers.has("Content-Range")) {
        void res.body?.cancel().catch(() => undefined);
        throw new SaveNotConfirmedError("partial response");
      }
      const data: unknown = res.status === 204 ? undefined : await res.json();
      session.assertCurrent(epoch);
      return confirmSaved(res.status, data, source);
    });
  },
  explain: (b: EvaluateRequest) => isMock ? delay(mockExplain(b))
    : withReadDeadline(undefined, "SHAP explanation timed out.", signal =>
        completedCalculation<ExplainResponse>("/predict/explain", b, "Explanation not confirmed", signal)),
  ranking: (b: EvaluateProjectRequest) => isMock ? delay(mockRanking(b))
    : withReadDeadline(undefined, "Country ranking timed out.", signal =>
        completedCalculation<EvaluateRankingResponse>("/evaluate/ranking", b, "Country ranking not confirmed", signal)),
  monteCarlo: (b: EvaluateProjectRequest & { n?: number }) => isMock ? delay(mockMonteCarlo(b))
    : withReadDeadline(undefined, "Simulation timed out.", signal =>
        completedCalculation<MonteCarloResponse>("/evaluate/monte-carlo", b, "Simulation result not confirmed", signal)),
  whatIf: (b: WhatIfRequest, signal?: AbortSignal) => isMock ? delay(mockWhatIf(b))
    : withReadDeadline(signal, "Sensitivity timed out", request =>
        completedCalculation<WhatIfResponse>("/what-if", b, "Sensitivity result not confirmed", request)),
};
