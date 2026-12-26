import { useQuery } from "@tanstack/react-query";
import { apiStream, IncompleteResponseError, ReadTimeoutError, withReadDeadline } from "@/api/client";
import { session } from "@/lib/session";
import { isEsgScore } from "@/lib/format";

export interface RegionESG {
  score: number;
  e_score: number;
  s_score: number;
  g_score: number;
}

export interface Region {
  confidence?: number;
  sources_used?: string[];
  updated_at?: string | null;
  /** What kind of number the score is, from the aggregator's own SCORE_KIND. */
  score_kind?: string | null;
  /** The reference period of the data behind it, from the rosstat snapshot. */
  score_vintage?: string | null;
  /** When the region's score stopped being confirmed by fresh data. */
  stale_since?: string | null;
  code: string;
  name: string;
  capital: string;
  district: string;
  lat: number;
  lon: number;
  population: number;
  esg: RegionESG | null;
}

interface ApiResp {
  regions: Region[];
  count: number;
  source: string;
}

function validDate(value: unknown) {
  if (value == null) return true;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(T|$)/.test(value) || !Number.isFinite(Date.parse(value))) return false;
  const day = value.slice(0, 10);
  return new Date(day).toISOString().slice(0, 10) === day;
}

function validRegion(row: Region) {
  if (!row || typeof row.code !== "string" || !row.code.trim() || row.score_kind !== "structural") return false;
  const sources = row.sources_used;
  if (sources != null && (!Array.isArray(sources) || new Set(sources).size !== sources.length ||
    !sources.every(s => typeof s === "string" && s.trim() !== "" && s === s.trim()))) return false;
  const esg = row.esg;
  return (row.score_vintage == null || typeof row.score_vintage === "string") &&
    validDate(row.updated_at) && validDate(row.stale_since) &&
    (esg === null || !!esg && [esg.score, esg.e_score, esg.s_score, esg.g_score].every(isEsgScore));
}

// A fallback is useful for diagnosing an empty database. It cannot provide
// figures for the marker, its colour, the polygon, the tooltip or the card.
async function readRegions(signal: AbortSignal): Promise<Region[] | null> {
  const { res, epoch } = await apiStream("/map/russia", { signal, cache: "no-store" });
  const incomplete = new IncompleteResponseError("Incomplete regional ESG data.");
  if (res.status !== 200 || res.headers.has("Content-Range")) {
    void res.body?.cancel().catch(() => undefined);
    throw incomplete;
  }
  const reply: ApiResp = await res.json();
  session.assertCurrent(epoch);
  if (reply?.source === "mock-esg-v1-fallback") return null;
  if (!["db-esg-v1-asyncpg", "db-esg-v2-sqlalchemy"].includes(reply?.source) ||
      !Array.isArray(reply.regions) || reply.regions.length !== reply.count ||
      !reply.regions.every(validRegion) || new Set(reply.regions.map(r => r.code)).size !== reply.count) {
    throw incomplete;
  }
  return reply.regions;
}

export function useRussiaMap(open: boolean) {
  const query = useQuery({
    queryKey: ["map-russia"],
    queryFn: ({ signal }) => withReadDeadline(signal, "Regional ESG data timed out.", readRegions),
    enabled: open,
    retry: false,
    refetchOnReconnect: q => q.state.status !== "error",
  });
  const ready = query.isSuccess && !query.isFetching && !query.isPaused;
  return {
    data: ready ? query.data ?? undefined : undefined,
    demo: ready && query.data === null,
    error: query.isError,
    timedOut: query.error instanceof ReadTimeoutError,
    loading: query.isFetching,
    offline: query.isPaused,
    retry: () => void query.refetch({ cancelRefetch: false }),
  };
}
