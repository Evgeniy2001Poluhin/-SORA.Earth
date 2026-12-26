import type { CalculationProvenance } from "@/api/endpoints/history";

export function isRecordedModelIdentity(identity: unknown): identity is string {
  // Normalize only for rejecting reserved markers. Preserve the recorded ID for exact comparisons.
  return typeof identity === "string" && !["", "unknown", "formula:macro"].includes(identity.trim().toLowerCase());
}

export interface ProbabilitySource {
  formula: boolean;
  identity?: string;
}

const UNVERIFIED: ProbabilitySource = { formula: false };

// A response can contain the direct calculation identity, a captured snapshot,
// or both. Where both exist, neither may override a conflicting source.
export function probabilitySource(
  provenance?: CalculationProvenance | null,
  returnedIdentity?: unknown,
): ProbabilitySource {
  if (provenance == null) {
    if (returnedIdentity === "formula:macro") return { formula: true };
    return isRecordedModelIdentity(returnedIdentity)
      ? { formula: false, identity: returnedIdentity } : UNVERIFIED;
  }
  const model = provenance.model;
  if (model?.status === "not_applicable" && (model.identity == null || model.identity === "formula:macro")) {
    return returnedIdentity == null || returnedIdentity === "formula:macro" ? { formula: true } : UNVERIFIED;
  }
  if (model?.status === "confirmed" && isRecordedModelIdentity(model.identity)
      && (returnedIdentity == null || returnedIdentity === model.identity)) {
    return { formula: false, identity: model.identity };
  }
  return UNVERIFIED;
}

/** A calculation-bound identity, never inferred from live registry/health. */
export function calculationModelText(identity?: unknown, status?: string): string {
  if (status === "not_applicable" && identity == null) return "Not used (formula-based probability)";
  if (!isRecordedModelIdentity(identity)) return "Not recorded for this calculation";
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
