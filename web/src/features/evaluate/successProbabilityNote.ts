// Wording for every place the ML success probability is shown.
//
// The model learned "success" from an administrative proxy (a project closed
// after its scheduled end), not from independently verified outcomes. Until a
// model trained on real outcomes replaces it, each display of the number says
// so. Import these constants rather than copying the text.

// All assessment endpoints return percentages. Check before rounding so
// e.g. 100.01 cannot become a seemingly valid 100%.
export function isProbabilityPercent(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}

export function recordedProbability(value: unknown, digits: 0 | 1 | 2, missing = "—"): string {
  if (value == null) return missing;
  return isProbabilityPercent(value) ? value.toFixed(digits) + "%" : "Invalid probability";
}

export const FORMULA_PROBABILITY_LABEL = "Formula-based success probability · unvalidated";
export const FORMULA_PROBABILITY_NOTE =
  "An unvalidated estimate computed from the formula inputs. Treat it as indicative.";
export const UNRECORDED_PROBABILITY_LABEL = "Success probability · unvalidated";
export const UNRECORDED_PROBABILITY_NOTE =
  "The probability source could not be verified. Treat this estimate as unvalidated.";

export const SUCCESS_PROBABILITY_LABEL = "ML success probability · unvalidated";

export const SUCCESS_PROBABILITY_NOTE =
  "Model estimate, not a validated forecast. The model learned \"success\" from an administrative proxy (a project closed after its scheduled end), not from independently verified outcomes. Treat it as indicative.";

// Under the training-time metrics. Those scores are measured against the same
// proxy label, so the note states the split and the limit, not the prediction.
export const TRAINING_METRICS_NOTE =
  "Training-time evaluation on a held-out split of the training data. The label is an administrative proxy (a project closed after its scheduled end), not an independently verified outcome, so these scores measure agreement with that proxy.";
