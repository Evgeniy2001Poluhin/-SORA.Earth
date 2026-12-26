import type { CalculationProvenance } from "./endpoints/history";

export type RiskLevel = "Low" | "Medium" | "High";
export interface EvaluateRequest {
  project_name: string; country: string; budget_usd: number;
  category?: string | null;
  co2_reduction_tons_per_year: number; social_impact_score: number; project_duration_months: number;
}
export interface EvaluateResponse {
  /** Identity captured by this calculation; unrelated to the v2 registry. */
  model_identity?: string | null;
  calculation_provenance?: CalculationProvenance;
  total_score: number; environment_score: number; social_score: number; economic_score: number;
  success_probability: number; success_probability_v2: number;
  recommendations: string[]; risk_level: RiskLevel;
  esg_weights: { environment: number; social: number; economic: number };
  region: string; lat: number; lon: number;
  country_benchmark: { country: string; co2_per_capita: number; renewable_share: number;
    esg_rank: number | null; hdi: number };
  /** POST /evaluate answers false and null; only ?save=true, answered 201, saves. */
  saved?: boolean;
  evaluation_id?: number | null;
}

/** A save the server confirmed: 201, saved=true and the id of the committed row. */
export interface SavedEvaluation extends EvaluateResponse {
  saved: true;
  evaluation_id: number;
  variant_of_evaluation_id?: number | null;
}
export interface ShapFeature {
  feature: string; value: number; shap_value: number;
  direction: "positive"|"negative"; impact: "high"|"medium"|"low";
}
export interface ExplainResponse {
  model_identity?: string | null;
  prediction: 0|1; probability: number; base_value: number;
  explanation: ShapFeature[];
  all_features: { name:string; direction:string; impact:string; shap_value:number; value:number }[];
}
export type CountriesMap = Record<string, string>;

// Shapes returned by POST /evaluate/monte-carlo, /evaluate/ranking and /what-if.
// Keep these aligned with app/api/evaluate.py.
/** POST /evaluate/monte-carlo, migrated to a declared contract.
 *
 *  `n` still means "simulations that produced a score" -- it always did, while
 *  reading as the number requested. `requested` and `failed` are stated beside
 *  it, and `requested === n + failed` holds, so a distribution built from part
 *  of the sample can say so instead of looking like a smaller request.
 *
 *  A run where every simulation raised is a 503, not a 200 with no numbers. */
export interface MonteCarloResponse {
  status: "ok";
  requested: number; n: number; failed: number;
  mean: number; stdev: number; min: number; max: number;
  p10: number; p50: number; p90: number;
  histogram: { edges: number[]; counts: number[] };
  reason_code: string | null;
}

export interface EvaluateRankingEntry {
  country: string;
  region?: string;
  total_score?: number;
  environment_score?: number;
  social_score?: number;
  economic_score?: number;
  success_probability?: number;
  risk_level?: string;
  error?: string;
}
export interface EvaluateRankingResponse { count: number; ranking: EvaluateRankingEntry[] }

// These endpoints take a project plus the resolved region the caller wants scored.
export type EvaluateProjectRequest = EvaluateRequest & { region?: string };

// POST /what-if is scored server-side from the backend Project field names,
// which differ from the *_usd / *_score names the evaluate form uses.
export type WhatIfRequest = Partial<EvaluateRequest> & {
  region?: string;
  budget: number;
  co2_reduction: number;
  social_impact: number;
  duration_months?: number;
};

export interface WhatIfVariation {
  new_value: number;
  new_score: number;
  score_change: number;
  new_probability: number;
  prob_change: number;
}
export interface WhatIfResponse {
  base: EvaluateResponse;
  variations: Record<string, WhatIfVariation>;
}

export type RankingItem = {
  country: string;
  co2_per_capita: number;
  renewable_share: number;
  esg_rank: number | null;
  hdi: number;
  gdp_per_capita: number;
  gini_index: number;
  gov_effectiveness: number | null;
};
export type RankingResponse = {
  total: number;
  limit: number;
  offset: number;
  data: RankingItem[];
};

// ============ NEW: discrepancy / uncertainty / explain-waterfall / drift-baseline ============

export type RecommendationLevel = "consensus" | "moderate_disagreement" | "high_disagreement";

export interface ModelProba { proba: number; weight: number; near_deterministic?: boolean }

export interface DiscrepancyResponse {
  models: {
    rf_v1: ModelProba;
    stacking_v2: ModelProba;
    calibrated_v2: ModelProba;
  };
  consensus: { weighted_proba: number; method: string };
  divergence: { max_spread: number; std: number; max_pair: [string, string] };
  tree_uncertainty: Partial<{ std: number; ci_90: [number, number]; n_trees: number }>;
  copied_from?: Record<string, string>;
  recommendation: RecommendationLevel | "comparison_unavailable";
}

export interface UncertaintyResponse {
  model_identity?: string | null;
  probability: number;
  prediction: { mean: number; median: number; lower_90: number; upper_90: number };
  tree_distribution: { std: number; n_trees: number; min: number; max: number; p5: number; p95: number; votes_for: number };
  confidence: "high" | "medium" | "low";
  uncertainty: { method: string; mean: number; std: number; ci_90: [number, number]; n_trees: number };
  reliability: "high" | "medium" | "low";
}

export interface DriftBaselineStatus {
  exists: boolean;
  fitted_at?: string;
  n_samples?: number;
  feature_count?: number;
}

export interface DriftBaselineFitResponse {
  status: "ok" | "fitted" | "skipped";
  n_samples: number;
  features: string[];
}

export interface ExplainLocalRequest {
  budget: number;
  co2_reduction: number;
  social_impact: number;
  duration_months: number;
}

export interface ExplainLocalContribution {
  feature: string;
  value: number;
  /** null when no SHAP value came back for the feature: unknown, not zero. */
  shap_value: number | null;
}

export interface ExplainLocalResponse {
  prediction: number;
  base_value: number;
  top_contributions: ExplainLocalContribution[];
}


// === drift v2 contract ===
// Extended baseline status returned by GET /api/v1/mlops/drift/baseline
export interface DriftBaselineStatusV2 extends DriftBaselineStatus {
  fitted?: boolean;
  n_features?: number;
  observations?: number;
  baseline_keys?: string[];
}

// Response of POST /api/v1/mlops/drift/simulate.
//
// Two 200s, and the type used to know only one. The endpoint debounces itself
// for two seconds and answers `skipped` -- which the page reported as
// "Simulated stable" anyway, because its success handler announced the mode it
// had asked for instead of reading the answer.
//
// `mode` and `shift_sigma` are null on the skip: the caller named a mode, the
// server applied none, and repeating the request back would describe work that
// did not happen.
export type DriftSimulateResponse =
  | {
      status: "simulated";
      mode: "stable" | "drift" | "custom";
      shift_sigma: number;
      shifts: Record<string, number>;
      observations: number;
      reason_code: string | null;
    }
  | {
      status: "skipped";
      mode: null;
      shift_sigma: null;
      shifts: Record<string, number>;
      observations: number;
      reason_code: string;
    };


// === mlops control room ===
export interface MlopsHealth {
  model_status: "healthy" | "degraded" | "down" | string;
  drift_status: "stable" | "drift_detected" | "no_baseline" | "insufficient_data" | string;
  observations_tracked: number;
  monitoring: { prometheus?: string; mlflow?: string; drift?: string };
}

// === service health: GET /api/v1/health ===
// Every field is optional on purpose. The payload is data from the server, and
// a field that is absent must render as "unknown", never as a default.
export interface ServiceHealth {
  status?: string;
  model_provenance?: { source?: string; model_version?: string };
  checks?: {
    models?: {
      status?: string;
      loaded?: boolean;
      xgboost_loaded?: boolean;
      neural_network_loaded?: boolean;
    };
  };
}

export interface ModelMeta {
  retrained_at: string;
  algorithm: string;
  n_estimators: number;
  max_depth: number;
  features: string[];
  total_samples: number;
}

export interface RetrainMetrics {
  accuracy: number;
  f1_score: number;
  best_f1: number;
  roc_auc: number;
  best_threshold: number;
  train_samples: number;
  test_samples: number;
  enrichment_from_log?: number;
}

export interface RetrainHistoryEntry {
  status: "success" | "failed" | string;
  trigger_source: string;
  started_at: string;
  finished_at: string;
  duration_sec: number;
  model_version: string;
  metrics?: RetrainMetrics;
}

export interface ModelSnapshot {
  model_version: string;
  fell_back: boolean;
}

export interface ModelStatus extends ModelSnapshot {
  current_threshold: number;
  meta: ModelMeta;
  retrain_history: RetrainHistoryEntry[];
}

export interface ModelMetrics extends ModelSnapshot {
  metrics: RetrainMetrics;
  meta: ModelMeta;
  models_available: string[];
}


// === auth + admin contracts ===
export interface LoginRequest { username: string; password: string; }
export interface Token { access_token: string; refresh_token: string; token_type: string; expires_in: number; }
export interface UserInfo { user_id: string; username: string; role: "admin" | "analyst" | "viewer" | "specialist" | string; }

export interface RetrainLogItem {
  id: number;
  started_at: string | null;
  finished_at: string | null;
  duration_sec: number | null;
  status: "success" | "failed" | string;
  trigger_source: string | null;
  job_name: string | null;
  model_version: string | null;
  data_version: string | null;
  message: string | null;
  error_message: string | null;
  metrics_json: string | null;
}
export interface RetrainLogResponse { items: RetrainLogItem[]; total: number; }

export interface FeatureImportanceEntry { name: string; importance: number; }
export interface FeatureImportanceResponse extends ModelSnapshot { features: FeatureImportanceEntry[]; }
