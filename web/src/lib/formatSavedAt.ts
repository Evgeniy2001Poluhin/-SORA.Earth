// Both the saved assessment and delivery APIs serialize UTC with optional
// microseconds. Date.parse by itself can silently turn February 31 into March.
export function isUtcTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || value.startsWith("0000-") ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(value)) return false;
  const seconds = value.slice(0, 19);
  const instant = new Date(seconds + "Z");
  return Number.isFinite(instant.getTime()) && instant.toISOString().startsWith(seconds);
}

export function formatSavedAt(row: { saved_at_utc?: string | null; created_at: string | null }): string {
  if (row.saved_at_utc != null) {
    if (!isUtcTimestamp(row.saved_at_utc)) return "Save time unverified";
    return new Date(row.saved_at_utc.slice(0, 19) + "Z").toLocaleString("en-GB", {
      timeZone: "UTC", timeZoneName: "short",
      year: "numeric", month: "short", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
  }
  return row.created_at ? row.created_at.replace("T", " ") + " (timezone unknown)" : "—";
}
