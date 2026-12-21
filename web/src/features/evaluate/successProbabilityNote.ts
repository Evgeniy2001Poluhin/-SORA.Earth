// Wording for every place the ML success probability is shown.
//
// scripts/fetch_wb_projects.py compares the recorded closing date to the
// date of extraction. It never compares actual and planned completion dates.
// Keep this example consistent across the assessment, print and metrics views.
const PROXY_EXAMPLE =
  "For example, a World Bank project with a positive budget can receive a positive label once its status is Closed and its closing date has passed.";

// All assessment endpoints return percentages. Check before rounding so
// e.g. 100.01 cannot become a seemingly valid 100%.
export function isProbabilityPercent(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}

export function recordedProbability(value: unknown, minDigits: 0 | 1 | 2, missing = "—"): string {
  if (value == null) return missing;
  if (!isProbabilityPercent(value)) return "Invalid probability";
  // Allow padding for tables, but never turn e.g. 99.99% into 100%.
  const padded = value.toFixed(minDigits);
  return (Number(padded) === value ? padded : String(value)) + "%";
}

export const FORMULA_PROBABILITY_LABEL = "Formula-based success probability · unvalidated";
export const FORMULA_PROBABILITY_NOTE =
  "An unvalidated estimate computed from the formula inputs. Treat it as indicative.";
export const UNRECORDED_PROBABILITY_LABEL = "Success probability · unvalidated";
export const UNRECORDED_PROBABILITY_NOTE =
  "The probability source could not be verified. Treat this estimate as unvalidated.";

export const SUCCESS_PROBABILITY_LABEL = "ML success probability · unvalidated";

export const SUCCESS_PROBABILITY_NOTE =
  "The model uses an administrative proxy for success. " + PROXY_EXAMPLE +
  " This estimate has not been validated against independently verified outcomes.";

// Under the training-time metrics. Those scores are measured against the same
// proxy label, so the note states the split and the limit, not the prediction.
export const TRAINING_METRICS_NOTE =
  "These scores measure agreement with an administrative proxy for success on a held-out split of the training data. " +
  PROXY_EXAMPLE + " The scores do not show whether projects met their objectives.";
