import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { withReadDeadline } from "@/api/client";
import { historyApi, IncompleteHistoryError } from "@/api/endpoints/history";
import { formatSavedAt } from "@/lib/formatSavedAt";
import { useAuth } from "@/store/auth";

// Only the specialist list is scoped to the current owner's projects. A name
// in that list is a review aid, never proof that this particular POST committed.
export function SaveRecovery() {
  const phase = useAuth(state => state.phase);
  const epoch = useAuth(state => state.epoch);
  const user = useAuth(state => state.user);
  const specialist = phase === "ready" && user?.role === "specialist";
  const recent = useQuery({
    queryKey: ["history", user?.user_id, epoch, "save-review"],
    enabled: false,
    gcTime: 0,
    retry: false,
    queryFn: ({ signal }) => withReadDeadline(signal, "History timed out.", async request => {
      const { items } = await historyApi.list({ limit: 5, offset: 0 }, { signal: request });
      if (items.some(row => !Number.isSafeInteger(row.id) || row.id <= 0) ||
          new Set(items.map(row => row.id)).size !== items.length) throw new IncompleteHistoryError();
      return items;
    }),
  });
  const rows = recent.isSuccess && !recent.isFetching && !recent.isPaused && recent.isFetchedAfterMount
    ? recent.data : undefined;
  return (
    <div className="ev-recovery">
      {specialist && <>
        <button type="button" className="ev-retry" disabled={recent.isFetching || recent.isPaused}
          onClick={() => void recent.refetch({ cancelRefetch: false })}>
          Check recent history
        </button>
        <div role="status" aria-label="Recent history">
          {recent.isPaused ? "Reconnect to check recent history."
            : recent.isFetching ? "Checking recent history…"
            : recent.isError ? "Could not verify recent history. Check again before saving."
            : rows && <>
              {rows.length ? <>
                <p>Up to five recent evaluations. A matching name alone cannot confirm this save.</p>
                <ul>{rows.map(row => <li key={row.id}>
                  <strong>#{row.id} · {row.name?.trim() || "Unnamed project"}</strong>
                  <span>{formatSavedAt(row)}</span>
                </li>)}</ul>
              </> : <p>No records returned. A save may still be processing.</p>}
            </>}
        </div>
      </>}
      <Link to="/history">View history</Link>
      <span>Opening the full history leaves this form and clears unsaved edits.</span>
    </div>
  );
}
