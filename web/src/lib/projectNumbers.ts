import type { EvaluateRequest } from "@/api/types";

// Match ProjectInput limits. The specialist forms use the displayed 1–10
// social scale, while the API also reads legacy records with zero.
export const PROJECT_NUMBERS = {
  budget_usd: { min: 1000, max: 100_000_000_000, step: "any" },
  co2_reduction_tons_per_year: { min: 0, max: 10_000, step: "any" },
  social_impact_score: { min: 1, max: 10, step: "any" },
  project_duration_months: { min: 1, max: 120, step: 1 },
} as const;

export type ProjectNumber = keyof typeof PROJECT_NUMBERS;
type ProjectNumbers = Pick<EvaluateRequest, ProjectNumber>;
const fields = Object.keys(PROJECT_NUMBERS) as ProjectNumber[];

export function projectNumberError(field: ProjectNumber, value: number) {
  // valueAsNumber is NaN for an empty or unfinished number. Keep it
  // distinct from a legitimate zero and check again before serialization.
  if (!Number.isFinite(value)) return "Enter a value.";
  const { min, max, step } = PROJECT_NUMBERS[field];
  if (value < min || value > max || (step === 1 && !Number.isInteger(value))) {
    const kind = step === 1 ? "a whole number" : "a value";
    return `Enter ${kind} from ${min.toLocaleString("en-US")} to ${max.toLocaleString("en-US")}.`;
  }
  return null;
}

export function validProjectNumbers(form: ProjectNumbers) {
  return fields.every(field => projectNumberError(field, form[field]) === null);
}
