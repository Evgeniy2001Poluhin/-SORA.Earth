import type { HistoryItem } from "@/api/endpoints/history";
import { isEsgScore } from "@/lib/format";
import { projectNumberError } from "@/lib/projectNumbers";

type Scored = Pick<Partial<HistoryItem>, "environment_score" | "social_score" |
  "economic_score" | "total_score" | "calculation_provenance" | "duration_months">;

export function projectPoints(row: Scored) {
  const snapshot = row.calculation_provenance;
  const method = snapshot?.methodology;
  if (snapshot?.schema_version !== 1 || method?.id !== "sora-esg-project-v1"
      || method.calculation_kind !== "project_formula_with_experimental_model") return null;
  const w = method.weights;
  if (!w || w.environment !== .4 || w.social !== .3 || w.economic !== .3
      || Object.keys(w).length !== 3 || !Array.isArray(snapshot.calculation_values)) return null;
  const entries = snapshot.calculation_values.filter(
    item => typeof item?.name === "string" && item.name.trim() === "duration_factor");
  if (entries.length !== 1) return null;
  const entry = entries[0], factor = entry.value;
  if (entry.status !== "known" || entry.unit !== "multiplier" || entry.source !== "SORA.Earth methodology"
      || typeof factor !== "number" || ![1, .95, .9].includes(factor)) return null;
  if (snapshot.inputs != null && !Array.isArray(snapshot.inputs)) return null;
  const durations = (snapshot.inputs ?? []).filter(
    item => typeof item?.name === "string" && item.name.trim() === "duration_months");
  if (durations.length > 1) return null;
  const recorded = durations[0];
  const months = recorded ? recorded.value : row.duration_months;
  if ((recorded && recorded.unit !== "months")
      || (row.duration_months != null && months !== row.duration_months)
      || typeof months !== "number" || projectNumberError("project_duration_months", months)
      || factor !== (months > 48 ? .9 : months > 36 ? .95 : 1)) return null;
  const scores = [row.environment_score, row.social_score, row.economic_score];
  if (!isEsgScore(row.total_score) || Number(row.total_score.toFixed(2)) !== row.total_score
      || !scores.every(isEsgScore)
      || !scores.every(n => Number.isInteger(n * 10))) return null;

  // Mirror the PDF. One decimal per component and two on the total allow
  // a difference of at most 0.05 × duration factor + 0.005 points.
  const values = scores.map((v, i) => v * 10 * [40, 30, 30][i] * Math.round(factor * 100));
  if (Math.abs(values.reduce((a, b) => a + b, 0) / 100000 - row.total_score) > .05 * factor + .005000001) return null;
  const items = values.map((value, i) => ({
    name: ["Environment", "Social", "Economic"][i],
    weight: [40, 30, 30][i],
    points: (Math.round(value / 1000) / 100).toFixed(2),
  }));
  return { factor, items };
}

export const economicLimit = "The economic component measures budget scale. Check cost effectiveness separately.";
