import type { ExplainResponse } from "./types";

// The RandomForest uses these nine inputs. A missing row can have zero
// effect, so a correct total alone cannot establish completeness.
const forestInputs = ["budget", "co2_reduction", "social_impact", "duration_months",
  "budget_per_month", "co2_per_dollar", "efficiency_score", "year", "quarter"];

export function usableExplanation(answer?: ExplainResponse): answer is ExplainResponse {
  if (!answer || !Number.isFinite(answer.probability) || answer.probability < 0 || answer.probability > 100 ||
      !Number.isFinite(answer.base_value) || answer.base_value < 0 || answer.base_value > 1 ||
      !Array.isArray(answer.explanation) || answer.explanation.length !== forestInputs.length) return false;

  const remaining = new Set(forestInputs);
  let total = answer.base_value;
  for (const row of answer.explanation) {
    if (!row || !remaining.delete(row.feature) || !Number.isFinite(row.value) ||
        !Number.isFinite(row.shap_value) || Math.abs(row.shap_value) > 1 ||
        (row.direction !== "positive" && row.direction !== "negative") ||
        (row.shap_value !== 0 && (row.shap_value > 0) !== (row.direction === "positive"))) return false;
    total += row.shap_value;
  }
  // In percentage points: 0.005 for probability, 10 × 0.00005 for the
  // rounded base and effects, plus 0.00001 for the API additivity tolerance.
  return Math.abs(total * 100 - answer.probability) <= 0.00551 + 1e-12;
}
