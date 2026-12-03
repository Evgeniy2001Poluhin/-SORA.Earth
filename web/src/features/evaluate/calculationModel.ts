/** A calculation-bound identity, never inferred from live registry/health. */
export function calculationModelText(identity?: unknown, status?: string): string {
  if (status === "not_applicable" || identity === "formula:macro") return "Not used (formula-based probability)";
  if (status === "unknown" || typeof identity !== "string" || !identity.trim() || identity === "unknown") return "Not recorded for this calculation";
  if (identity.startsWith("seed:")) return "Bundled seed model: " + identity;
  if (identity.startsWith("active:")) return "Activated model: " + identity;
  return identity;
}

export const CALCULATION_MODEL_NOTE = "Recorded for this calculation. The header shows a separate model registry; model identity does not validate predictive accuracy.";
