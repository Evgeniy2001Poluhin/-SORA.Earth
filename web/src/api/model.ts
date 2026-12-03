/** Identity of the separate v2 model registry, never the v1 calculation model. */
export type ModelVersionInfo = { name: string; alias: string; version: string };

export async function fetchModelVersion(): Promise<ModelVersionInfo> {
  const r = await fetch("/api/v2/model/version");
  if (!r.ok) throw new Error("model registry unavailable (" + r.status + ")");
  const j: Partial<ModelVersionInfo> = await r.json();
  // v1 model/status describes another model. Never enrich registry identity
  // with its training dates, sample counts or thresholds.
  return {
    name: typeof j.name === "string" ? j.name : "model registry",
    alias: typeof j.alias === "string" ? j.alias : "",
    version: typeof j.version === "string" ? j.version : "",
  };
}

export async function reloadModel(): Promise<{ status: string; version: string }> {
  return { status: "noop", version: "n/a" };
}
