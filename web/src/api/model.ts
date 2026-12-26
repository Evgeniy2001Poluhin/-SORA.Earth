/** Identity of the separate v2 model registry, never the v1 calculation model. */
export type ModelVersionInfo = {
  name: string; alias: string; version: string;
  status?: "not_registered" | "alias_missing" | "offline" | "registered";
};

export async function fetchModelVersion(): Promise<ModelVersionInfo> {
  const r = await fetch("/api/v2/model/version?metadata_only=true");
  if (r.status !== 200 || r.headers.has("Content-Range")) throw new Error("Registry unavailable");
  const j: Partial<Omit<ModelVersionInfo, "version">> & { version?: string | null } = await r.json();
  if (!j || typeof j !== "object" || Array.isArray(j)
    || (j.status !== undefined && (!["not_registered", "alias_missing", "offline", "registered"].includes(j.status)
      || (j.status === "registered"
        ? typeof j.version !== "string" || !/^[1-9]\d*$/.test(j.version)
          || typeof j.name !== "string" || !j.name.trim() || typeof j.alias !== "string" || !j.alias.trim()
        : j.version !== null)))) {
    throw new Error("Registry status could not be verified");
  }
  // v1 model/status describes another model. Never enrich registry identity
  // with its training dates, sample counts or thresholds.
  return {
    name: typeof j.name === "string" ? j.name : "model registry",
    alias: typeof j.alias === "string" ? j.alias : "",
    version: typeof j.version === "string" && j.version !== "None" ? j.version : "",
    ...(j.status && {status: j.status}),
  };
}

export async function reloadModel(): Promise<{ status: string; version: string }> {
  return { status: "noop", version: "n/a" };
}
