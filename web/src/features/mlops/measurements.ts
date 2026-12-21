import type { ModelSnapshot } from "@/api/types";

export function textValue(v: unknown): v is string {
  return typeof v === "string" && !!v.trim();
}

export function count(v: unknown) {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

export function fraction(v: unknown) {
  return typeof v === "number" && v >= 0 && v <= 1 ? v : null;
}

export function duration(v: unknown) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v.toFixed(1) + "s" : "—";
}

// The requests can straddle promotion or be answered by different workers.
// Neither two absent IDs nor two explicit "unknown"s establish provenance.
export function sameSnapshot(a?: ModelSnapshot, b?: ModelSnapshot) {
  return !!a && !!b && textValue(a.model_version) && a.model_version !== "unknown"
    && a.model_version === b.model_version && typeof a.fell_back === "boolean" && a.fell_back === b.fell_back;
}

export function validRun(row: unknown): boolean {
  if (!row || typeof row !== "object" || !("status" in row) || !textValue(row.status)) return false;
  return ["trigger_source", "job_name", "model_version"].every(key => {
    const value = (row as Record<string, unknown>)[key];
    return value == null || typeof value === "string";
  });
}
