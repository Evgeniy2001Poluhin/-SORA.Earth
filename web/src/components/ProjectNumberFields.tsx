import type { EvaluateRequest } from "@/api/types";
import { PROJECT_NUMBERS, projectNumberError, type ProjectNumber } from "@/lib/projectNumbers";

const fields = [
  ["budget_usd", "budget", "Budget (USD)"],
  ["co2_reduction_tons_per_year", "co2", "CO₂ Reduction (t/yr)"],
  ["social_impact_score", "social", "Social Impact (1–10)"],
  ["project_duration_months", "duration", "Duration (months)"],
] as const;

export function ProjectNumberFields({ form, onChange, prefix, className }: {
  form: Pick<EvaluateRequest, ProjectNumber>;
  onChange: (field: ProjectNumber, value: number) => void;
  prefix: string;
  className: string;
}) {
  return fields.map(([field, suffix, label]) => {
    const id = prefix + "-" + suffix;
    const value = form[field];
    const error = projectNumberError(field, value);
    return (
      <div key={field} className={className}>
        <label id={id + "-label"} htmlFor={id}>{label}</label>
        <input id={id} type="number" required {...PROJECT_NUMBERS[field]}
          value={Number.isFinite(value) ? value : ""}
          onChange={event => onChange(field, event.currentTarget.valueAsNumber)}
          aria-invalid={!!error} aria-describedby={error ? id + "-error" : undefined} />
        {error && <small id={id + "-error"} role="alert">{error}</small>}
      </div>
    );
  });
}
