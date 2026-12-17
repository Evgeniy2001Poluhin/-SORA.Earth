import type { CalculationProvenance } from "@/api/endpoints/history";

export function isFormulaProbability(identity?: unknown, status?: string): boolean {
  return status === "not_applicable" || identity === "formula:macro";
}

export function isRecordedModelIdentity(identity: unknown): identity is string {
  return typeof identity === "string" && identity.trim() !== "" && identity !== "unknown";
}

export function probabilitySource(provenance?: CalculationProvenance | null) {
  const model = provenance?.model;
  const formula = isFormulaProbability(model?.identity, model?.status);
  const identity = model?.status === "confirmed" && !formula && isRecordedModelIdentity(model.identity)
    ? model.identity : undefined;
  return { formula, identity };
}

/** A calculation-bound identity, never inferred from live registry/health. */
export function calculationModelText(identity?: unknown, status?: string): string {
  if (isFormulaProbability(identity, status)) return "Not used (formula-based probability)";
  if (status === "unknown" || !isRecordedModelIdentity(identity)) return "Not recorded for this calculation";
  if (identity.startsWith("seed:")) return "Bundled seed model: " + identity;
  if (identity.startsWith("active:")) return "Activated model: " + identity;
  return identity;
}

export function compareModelPrediction(
  evaluation?: { model_identity?: string | null; success_probability?: number },
  prediction?: { model_identity?: string | null; probability?: number },
): "match" | "unverified" | "model_mismatch" | "prediction_mismatch" {
  const identitiesKnown = [evaluation?.model_identity, prediction?.model_identity].every(isRecordedModelIdentity);
  if (identitiesKnown && evaluation?.model_identity !== prediction?.model_identity) return "model_mismatch";

  const probabilitiesKnown = Number.isFinite(evaluation?.success_probability) && Number.isFinite(prediction?.probability);
  if (probabilitiesKnown && evaluation?.success_probability !== prediction?.probability) return "prediction_mismatch";

  return identitiesKnown && probabilitiesKnown ? "match" : "unverified";
}

export const CALCULATION_MODEL_NOTE = "Recorded for this calculation. The header shows a separate model registry; model identity does not validate predictive accuracy.";
