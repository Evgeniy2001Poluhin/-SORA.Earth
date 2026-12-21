import { fmtMoney, isEsgScore, recordedScore } from "@/lib/format";
import { formatSavedAt } from "@/lib/formatSavedAt";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { canRetryHistoryRead, historyApi, IncompleteHistoryError } from "../../api/endpoints/history";
import type { HistoryParams } from "../../api/endpoints/history";
import { ApiError, ReadTimeoutError } from "@/api/client";
import { useAuth } from "@/store/auth";
import { historyTitle } from "@/app/access";
import { isSessionEnded, session } from "@/lib/session";
import { recordedProbability } from "../evaluate/successProbabilityNote";
import "./history.css";

const PAGE = 20;
const RISKS: Array<"LOW" | "MED" | "HIGH"> = ["LOW", "MED", "HIGH"];

export default function HistoryPage() {
  const entry = useLocation().key;
  const epoch = useAuth((s) => s.epoch);
  const account = useAuth((s) => s.user?.user_id);
  return <HistoryView key={JSON.stringify([epoch, account, entry])} entry={entry} />;
}

function HistoryView({ entry }: { entry: string }) {
  const nav = useNavigate();
  const client = useQueryClient();
  const user = useAuth((s) => s.user);
  const phase = useAuth((s) => s.phase);
  const epoch = useAuth((s) => s.epoch);
  // Only a short return from a snapshot to this browser entry restores the
  // selection. No filter values in URLs, history.state or persistent storage.
  const returnKey = useMemo(() => ["history-return", epoch, user?.user_id, entry],
    [epoch, user?.user_id, entry]);
  const [returned] = useState(() => client.getQueryData<{ params: HistoryParams; id: number }>(returnKey));
  const [params, setParams] = useState<HistoryParams>(returned?.params ?? { limit: PAGE, offset: 0 });
  const returnedRow = useRef<HTMLButtonElement>(null);
  const focusPending = useRef(!!returned);
  useEffect(() => {
    client.removeQueries({ queryKey: returnKey, exact: true });
  }, [client, returnKey]);

  function openSnapshot(id: number) {
    client.setQueryData(returnKey, { params, id });
    nav("/evaluate?snapshot=" + id);
  }

  // Server state belongs to the query cache, not to an effect that writes state.
  // Keyed by account and session generation, so one account's rows are never
  // served from the cache to the next, even within staleTime; and not sent
  // until the stored session has been checked.
  const query = useQuery({
    queryKey: ["history", user?.user_id ?? "anonymous", epoch, params],
    queryFn: ({ signal }) => historyApi.list(params, { signal }),
    enabled: phase === "ready",
    retry: false,
    refetchOnReconnect: q => q.state.status !== "error",
  });
  // Absent and empty are different answers (#236). `/history` answers 200 with
  // `items` and `total` every time; a failed request has no answer at all, and
  // used to reach the screen as "0 evaluations · avg score 0.0" beside
  // "No evaluations match the current filters." -- a count nobody took. So
  // `total` stays undefined until the server says it, and every figure below
  // is drawn only from an answer.
  // An ID is both a row's identity and its destination. Never let duplicate
  // or malformed IDs make two different records open the same assessment.
  const items = query.data?.items;
  const invalidIds = query.isSuccess && (!Array.isArray(items) ||
    items.some(item => !Number.isSafeInteger(item?.id) || item.id <= 0) ||
    new Set(items.map(item => item.id)).size !== items.length);
  const err = invalidIds ? "Could not verify the evaluation IDs. Reload history."
    : query.error instanceof ReadTimeoutError ? "History timed out. Your filters are unchanged."
    : query.error instanceof IncompleteHistoryError ? query.error.message
    : query.error ? "History is unavailable. Try again later." : null;
  const data = err || query.isPaused ? { items: [], total: undefined } : { items: items ?? [], total: query.data?.total };
  const loading = query.isPending || query.isPaused;
  // A reloaded page can shift while the snapshot is open. Wait for the
  // requested page and never move focus from a control the user already chose.
  useEffect(() => {
    if (!focusPending.current) return;
    if (!err && !query.isPaused && params === returned?.params && document.activeElement === document.body) {
      if (loading || query.isFetching) return;
      returnedRow.current?.focus();
    }
    focusPending.current = false;
  }, [err, loading, params, query.isFetching, query.isPaused, returned]);

  const status = query.error instanceof ApiError ? query.error.status : null;

  const page = Math.floor((params.offset || 0) / PAGE) + 1;
  const pages = data.total != null ? Math.max(1, Math.ceil(data.total / PAGE)) : null;
  const set = (patch: Partial<HistoryParams>) => setParams((p) => ({ ...p, ...patch, offset: 0 }));

  // `/history` returns the count for the filters and one page of rows, and no
  // aggregate (app/api/evaluate.py, `get_history`: `items`, `total`). So this
  // mean covers only the rows on screen, and the label says "page average".
  // The mean of no rows is not 0.0; it is nothing. And a row without a score
  // is not a row that scored zero: `evaluations.total_score` is a nullable
  // column, and `a + null` counted it as one.
  const avgScore = useMemo(() => {
    const scored = data.items
      .map((x) => x.total_score)
      .filter(isEsgScore);
    return scored.length ? scored.reduce((a, v) => a + v, 0) / scored.length : null;
  }, [data.items]);

  return (
    <div className="hist-page">
      <div className="eyebrow">EVALUATION LOG</div>
      <h1 className="hist-title">{historyTitle(user)}</h1>
      <div className="ev-meta">
        <span>{data.total ?? "—"} {data.total === 1 ? "evaluation" : "evaluations"}</span>
        <span aria-hidden="true">·</span>
        <span>page average score {avgScore != null ? avgScore.toFixed(1) : "—"}</span>
        <span aria-hidden="true">·</span>
        <span>page {page} of {pages ?? "—"}</span>
      </div>

      <div className="hist-filters">
        <input
          className="hist-input"
          aria-label="Filter by region"
          placeholder="Region…"
          value={params.region || ""}
          onChange={(e) => set({ region: e.target.value || undefined })}
        />
        <div className="hist-pills">
          {RISKS.map((r) => (
            <button
              key={r}
              aria-pressed={params.risk_level === r}
              className={"ev-tab" + (params.risk_level === r ? " active" : "")}
              onClick={() => set({ risk_level: params.risk_level === r ? undefined : r })}
            >
              {r}
            </button>
          ))}
        </div>
        <div className="hist-date">
          <label htmlFor="history-date-from">Saved from (UTC)</label>
          <div className="hist-calendar">
            <input id="history-date-from" type="date" className="hist-input" aria-describedby="history-date-note"
              value={params.date_from || ""}
              onChange={(e) => set({ date_from: e.target.value || undefined })} />
            {!params.date_from && <span aria-hidden="true">Any date</span>}
          </div>
        </div>
        <div className="hist-date">
          <label htmlFor="history-date-to">Saved through (UTC)</label>
          <div className="hist-calendar">
            <input id="history-date-to" type="date" className="hist-input" aria-describedby="history-date-note"
              value={params.date_to || ""}
              onChange={(e) => set({ date_to: e.target.value || undefined })} />
            {!params.date_to && <span aria-hidden="true">Any date</span>}
          </div>
        </div>
        <button className="hist-reset" onClick={() => setParams({ limit: PAGE, offset: 0 })}>Reset</button>
      </div>

      <p id="history-date-note" className="hist-date-note">
        <strong aria-live="polite">
          {params.date_from && params.date_to
            ? `Selected dates · ${params.date_from} to ${params.date_to} (UTC)`
            : params.date_from ? `From ${params.date_from} (UTC) · no end date`
            : params.date_to ? `Through ${params.date_to} (UTC) · no start date`
            : "All dates · no date filter"}
        </strong>
        Dates include the whole UTC day. Older records with an unknown save time appear when date filters are cleared.
      </p>

      <HistoryExport key={epoch} offline={query.isPaused} />
      {query.isPaused && <p role="status" className="hist-date-note">
        Offline. History will load with the selected filters when you reconnect.
      </p>}
      {!query.isPaused && err && <div className="hist-error" role="alert">
        {status === 401
          ? "Sign in to view evaluation history"
          : status === 403
          ? "Evaluation history is not available for your role"
          : status === 422
          ? "Choose a valid UTC date range: the start must not follow the end."
          : `Failed to load: ${err}`}
        {(invalidIds || canRetryHistoryRead(query.error)) && (
          <button type="button" className="hist-reset" disabled={query.isFetching}
            onClick={() => void query.refetch({ cancelRefetch: false })}>Retry history</button>
        )}
      </div>}

      <div className="hist-table">
        <div className="hist-row hist-head">
          <div>Time</div>
          <div>Project / Region</div>
          <div>Score</div>
          <div title="Unvalidated estimate. Open the saved evaluation to check its recorded source.">Prob · unvalidated</div>
          <div>Risk</div>
          <div>Budget</div>
          <div>Months</div>
        </div>
        {loading && !query.isPaused &&
          Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="hist-row hist-skel">
              <div /><div /><div /><div /><div /><div /><div />
            </div>
          ))}
        {!loading && !err && data.items.length === 0 && (
          <div className="cr-empty">No evaluations match the current filters.</div>
        )}
        {!loading &&
          data.items.map((it) => (
            <button
              key={it.id}
              ref={it.id === returned?.id ? returnedRow : undefined}
              className="hist-row hist-item"
              onClick={() => openSnapshot(it.id)}
            >
              <div className="tn hist-time">{formatSavedAt(it)}</div>
              <div className="hist-project">
                <span>{it.name ?? "Unnamed evaluation"}</span>
                <small>
                  <span>Evaluation #{it.id}</span> · <span>{it.region ?? "—"}</span>
                  {it.variant_of_evaluation_id != null && <> · <span>Variant of #{it.variant_of_evaluation_id}</span></>}
                </small>
              </div>
              <div className="tn" data-label="ESG score">{recordedScore(it.total_score)}</div>
              <div className="tn hist-estimate" data-label="Success probability · unvalidated">{recordedProbability(it.success_probability, 0)}</div>
              <div data-label="Risk" className={"hist-risk r-" + (it.risk_level || "").toLowerCase()}>{it.risk_level ?? "—"}</div>
              <div className="tn" data-label="Budget (USD)">{it.budget != null ? fmtMoney(it.budget) : "—"}</div>
              <div className="tn" data-label="Months">{it.duration_months ?? "—"}</div>
            </button>
          ))}
      </div>

      <div className="hist-pager">
        <button
          disabled={page <= 1}
          onClick={() => setParams((p) => ({ ...p, offset: Math.max(0, (p.offset || 0) - PAGE) }))}
        >
          ← Prev
        </button>
        <span>Page {page} / {pages ?? "—"}</span>
        <button
          disabled={pages == null || page >= pages}
          onClick={() => setParams((p) => ({ ...p, offset: (p.offset || 0) + PAGE }))}
        >
          Next →
        </button>
      </div>
    </div>
  );
}

// The export lifetime belongs to the account, independent of list filters.
function HistoryExport({ offline }: { offline: boolean }) {
  const [cancelled, setCancelled] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [csvError, setCsvError] = useState<string | null>(null);
  const exportRequest = useRef<AbortController | null>(null);
  useEffect(() => () => {
    exportRequest.current?.abort();
    exportRequest.current = null;
  }, []);

  // The whole history this account may read: the server ignores the page's
  // filters for the export (app/api/evaluate.py export_csv), and so does the
  // label. Through the shared transport, so it carries the Bearer and is
  // aborted with the session; a Blob that arrives after the account changed is
  // refused before it can become a download.
  const downloadCSV = async () => {
    if (exportRequest.current) return;
    const controller = new AbortController();
    exportRequest.current = controller;
    setCancelled(false);
    setExporting(true);
    setCsvError(null);
    const started = session.epoch();
    const isCurrent = () => !controller.signal.aborted && session.isCurrent(started);
    try {
      const blob = await historyApi.exportCsv({ signal: controller.signal });
      if (!isCurrent()) return;
      const a = document.createElement("a");
      const url = URL.createObjectURL(blob);
      try {
        a.href = url;
        a.download = "sora_earth_projects.csv";
        document.body.appendChild(a);
        a.click();
      } finally {
        a.remove();
        URL.revokeObjectURL(url);
      }
    } catch (e) {
      if (isSessionEnded(e) || !isCurrent()) return;
      if (e instanceof ApiError && e.status === 401) setCsvError("Sign in to export CSV");
      else if (e instanceof ApiError && e.status === 403) setCsvError("CSV export is not available for your role");
      else if (e instanceof ApiError) setCsvError(`Failed to download CSV: ${e.status}`);
      else if (e instanceof IncompleteHistoryError) setCsvError("CSV is incomplete or invalid. Try exporting again.");
      else setCsvError("Could not download CSV. Try exporting again.");
    } finally {
      if (exportRequest.current === controller) {
        exportRequest.current = null;
        setExporting(false);
      }
    }
  };

  const cancelExport = () => {
    exportRequest.current?.abort();
    exportRequest.current = null;
    setExporting(false);
    setCancelled(true);
  };

  return (
    <div className="hist-download">
      <div>
        <span id="csv-scope">CSV includes all accessible evaluations. Page filters do not apply.</span>
        <div id="csv-probability">Success Probability is an unvalidated estimate on a 0–100 scale. A value of 27.5 means 27.5%.</div>
        {cancelled && <span role="status">Export cancelled.</span>}
        {csvError && <span className="hist-error" role="alert">{csvError}</span>}
      </div>
      <button type="button" className="hist-export" disabled={exporting || offline}
        onClick={downloadCSV} aria-describedby="csv-scope csv-probability">
        {exporting ? "Exporting CSV…" : "Export CSV (all)"}
      </button>
      {exporting && <button type="button" className="hist-reset" onClick={cancelExport}>Cancel export</button>}
    </div>
  );
}
