import { onlineManager, useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Link, useParams } from "react-router-dom";
import { ApiError, ReadTimeoutError } from "@/api/client";
import { reportApi, UnconfirmedComparison } from "@/api/endpoints/report";
import { usePdfDownload } from "@/lib/usePdfDownload";
import { COMPARISON_NOTE_LIMIT, historyApi, UnconfirmedConclusion, type HistoryItem, type SavedComparison } from "@/api/endpoints/history";
import { isSessionEnded } from "@/lib/session";
import { immediateSaveOptions, OfflineSaveError } from "@/app/queryClient";
import { formatSavedAt } from "@/lib/formatSavedAt";
import { useAuth } from "@/store/auth";
import { calculationModelText, probabilitySource } from "../evaluate/calculationModel";
import {
  FORMULA_PROBABILITY_LABEL, FORMULA_PROBABILITY_NOTE, SUCCESS_PROBABILITY_LABEL,
  SUCCESS_PROBABILITY_NOTE, UNRECORDED_PROBABILITY_LABEL, UNRECORDED_PROBABILITY_NOTE, recordedProbability,
} from "../evaluate/successProbabilityNote";
import "./compare.css";
import { ProjectPoints } from "../evaluate/ProjectPoints";

const NOT_RECORDED = "Not recorded";
const UNAVAILABLE = "Saved comparison unavailable.";

function RecordCard({ label, row }: { label: string; row: HistoryItem }) {
  const { formula, identity } = probabilitySource(row.calculation_provenance);
  return (
    <section className="card cmp-col cmp-saved-card">
      <h2>{label}</h2>
      <small>Evaluation #{row.id}</small>
      <Link to={"/evaluate?snapshot=" + row.id}>{row.name ?? "Unnamed evaluation"}</Link>
      <dl>
        <div><dt>Saved</dt><dd>{formatSavedAt(row)}</dd></div>
        <div><dt>Methodology</dt><dd>{row.calculation_provenance?.methodology?.id ?? NOT_RECORDED}</dd></div>
        <div><dt title={formula ? FORMULA_PROBABILITY_NOTE : identity ? SUCCESS_PROBABILITY_NOTE : UNRECORDED_PROBABILITY_NOTE}>
          {formula ? FORMULA_PROBABILITY_LABEL : identity ? SUCCESS_PROBABILITY_LABEL : UNRECORDED_PROBABILITY_LABEL}
        </dt><dd>{recordedProbability(row.success_probability, 2, NOT_RECORDED)}</dd></div>
        <div><dt>Model used</dt><dd>{calculationModelText(identity, formula ? "not_applicable" : undefined)}</dd></div>
      </dl>
      <ProjectPoints row={row} />
    </section>
  );
}

type Review = "idle" | "loading" | "failed" | { note: string | null };

function subscribeToConnection(changed: () => void) {
  return onlineManager.subscribe(changed);
}

function ConclusionReview({ originalId, variantId, unconfirmed, resolve, reload }: {
  unconfirmed: boolean;
  originalId: number;
  variantId: number;
  resolve: (note: string | null, choice: "draft" | "saved") => void;
  reload: () => void;
}) {
  const [review, setReview] = useState<Review>("idle");
  // Do not queue a refetch that would later unmount an edited draft.
  const online = useSyncExternalStore(subscribeToConnection, () => onlineManager.isOnline());
  // Refetching the page query unmounts the editor. Read this snapshot only for
  // the current review and cancel it when the session or comparison changes.
  useEffect(() => {
    if (review !== "loading") return;
    const controller = new AbortController();
    const { signal } = controller;
    historyApi.comparison(variantId, signal).then(pair => {
      if (signal.aborted) return;
      if (!pair || pair.original.id !== originalId || !pair.can_edit_note) {
        setReview("failed");
        return;
      }
      setReview({ note: pair.note });
    }).catch(() => {
      if (!signal.aborted) setReview("failed");
    });
    return () => controller.abort();
  }, [originalId, variantId, review]);

  if (typeof review === "object") {
    return <section className="cmp-review" aria-labelledby="cmp-review-title" aria-live="polite">
      <h3 id="cmp-review-title">Saved conclusion from server</h3>
      <p dir="auto">{review.note ?? "No saved conclusion."}</p>
      <small>Keep editing your draft or replace it with this version. Only Save conclusion writes changes.</small>
      <div className="cmp-conclusion-actions">
        <button type="button" className="btn-primary" onClick={() => resolve(review.note, "draft")}>Keep my draft</button>
        <button type="button" className="btn-secondary" onClick={() => resolve(review.note, "saved")}>Use saved conclusion</button>
      </div>
    </section>;
  }
  return <>
    <p role="alert">{review === "failed"
      ? "Could not load the saved conclusion. Your draft is still here."
      : unconfirmed
        ? "Could not confirm the save. Your draft is still here. Review the saved version before trying again."
        : "The conclusion changed in another tab. Review the saved version before saving your draft."}</p>
    {!online && <p role="status">Offline. Keep editing your draft. Reconnect to review or reload the saved conclusion.</p>}
    <div className="cmp-conclusion-actions">
      <button type="button" className="btn-secondary" disabled={!online || review === "loading"}
        onClick={() => setReview("loading")}>
        {review === "loading" ? "Loading saved conclusion…" : "Review saved conclusion"}
      </button>
      <button type="button" className="btn-secondary" disabled={!online} onClick={() => { if (onlineManager.isOnline()) reload(); }}>Discard draft and reload</button>
    </div>
  </>;
}

// BrowserRouter changes pages without triggering beforeunload. Intercept
// plain same-tab links while this editor has work at risk, including the
// shell navigation. Session expiry, logout and account switches stay unblocked.
function useConclusionGuard(unsaved: boolean, saving: boolean) {
  useEffect(() => {
    if (!unsaved && !saving) return;
    function beforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    function followLink(event: MouseEvent) {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey ||
          event.shiftKey || event.altKey || !(event.target instanceof Element)) return;
      const link = event.target.closest<HTMLAnchorElement>("a[href]");
      if (!link || link.hasAttribute("download") || (link.target && link.target !== "_self") ||
          link.origin !== window.location.origin || link.getAttribute("href")?.startsWith("#") ||
          (link.pathname === window.location.pathname && link.search === window.location.search)) return;
      const message = saving
        ? "Saving is still in progress. Leave without checking whether the conclusion was saved?"
        : "Leave this comparison and discard your unsaved conclusion?";
      if (!window.confirm(message)) event.preventDefault();
    }
    window.addEventListener("beforeunload", beforeUnload);
    document.addEventListener("click", followLink, true);
    return () => {
      window.removeEventListener("beforeunload", beforeUnload);
      document.removeEventListener("click", followLink, true);
    };
  }, [unsaved, saving]);
}

function Comparison({ comparison, reload }: { comparison: SavedComparison; reload: () => void }) {
  const { original, variant, evidence } = comparison;
  const canEdit = comparison.can_edit_note === true;
  const [storedNote, setStoredNote] = useState(comparison.note);
  const { download, pending, cancel, cancelled, error, clearError } = usePdfDownload({ canEditNote: canEdit && !!storedNote });
  const [reloadRequired, setReloadRequired] = useState(false);
  async function loadBrief(signal: AbortSignal) {
    try {
      return await reportApi.comparisonPdf(variant.id, original.id, storedNote, signal);
    } catch (reason) {
      if (!signal.aborted && (reason instanceof UnconfirmedComparison ||
          (reason instanceof ApiError && reason.status === 409))) {
        setReloadRequired(true);
      }
      throw reason;
    }
  }
  const [draft, setDraft] = useState(comparison.note ?? "");
  const [updated, setUpdated] = useState(false);
  // A second submit can arrive before React renders the disabled button.
  const saving = useRef(false);
  const save = useMutation({
    ...immediateSaveOptions,
    onSettled: () => { saving.current = false; },
    mutationFn: (note: string | null) => historyApi.saveComparisonNote(variant.id, note, storedNote),
    onSuccess: ({ note }) => {
      clearError();
      setStoredNote(note);
      setDraft(note ?? "");
      setUpdated(true);
    },
  });
  const cleanDraft = draft.trim().replace(/\s+/gu, " ") || null;
  const dirty = cleanDraft !== storedNote;
  const unconfirmed = save.error instanceof UnconfirmedConclusion;
  const needsReview = unconfirmed || (save.error instanceof ApiError && save.error.status === 409);
  useConclusionGuard(dirty || needsReview, save.isPending);
  const total = evidence.scores[0];
  const partial = !!evidence.excluded_inputs?.length;
  const emptyChanges = partial ? "No other changes in the recorded inputs." : "No differences in the recorded inputs.";
  const baseProbability = probabilitySource(original.calculation_provenance);
  const variantProbability = probabilitySource(variant.calculation_provenance);
  const probabilityNote = [baseProbability, variantProbability].some(source => !source.formula && !source.identity)
    ? "A shared model identity could not be verified."
    : baseProbability.formula !== variantProbability.formula
      ? "The probability sources differ between the records."
      : baseProbability.identity !== variantProbability.identity
        ? "The probabilities came from different recorded models."
        : null;

  return (
    <>
      <div className="cmp-report-actions">
        <button type="button" className="btn-primary" disabled={pending || dirty || save.isPending || needsReview || reloadRequired}
          onClick={() => void download(loadBrief,
            "SORA_Comparison_" + variant.id + ".pdf")}>
          {pending ? "Preparing report…" : "Download comparison PDF"}
        </button>
        {pending && <button type="button" className="btn-secondary" onClick={cancel}>Cancel download</button>}
        {cancelled && <p role="status">PDF download cancelled.</p>}
        {dirty && <p>Save or discard the draft conclusion before downloading.</p>}
        {reloadRequired ? <>
          <p role="alert">Could not verify the displayed conclusion. Reload the comparison before downloading.</p>
          <button type="button" className="btn-secondary" onClick={reload}>Reload comparison</button>
        </> : error && <p role="alert">{error}</p>}
      </div>
      <section className="card cmp-col cmp-decision" aria-labelledby="saved-comparison-summary">
        <h2 id="saved-comparison-summary">Decision summary</h2>
        {partial && <p className="cmp-notice">Repeated inputs excluded. Review both saved evaluations before deciding.</p>}
        {evidence.changes.length ? <ul>
          {evidence.changes.slice(0, 2).map(row => (
            <li key={row.label}><strong>{row.label}</strong> {row.original} → {row.variant}</li>
          ))}
          {evidence.changes.length > 2 && <li><a href="#saved-comparison-inputs">See all changed inputs</a></li>}
        </ul> : <p>{emptyChanges}</p>}
        {total && <p><strong>Total ESG index</strong> {total.original} → {total.variant}
          {total.change !== null && <> ({total.change} points)</>}</p>}
        {evidence.method_status !== "matching" && <p className="cmp-notice">{evidence.method_status === "different"
          ? "Recorded methodologies or weights differ. Score changes are unavailable."
          : "Comparable methodology details are missing. Score changes are unavailable."}</p>}
        {evidence.method_status === "matching" && evidence.scores.length > 1 && <dl className="cmp-summary-scores">
          {evidence.scores.slice(1).map(row => (
            <div key={row.label}><dt>{row.label}</dt><dd>{row.change ?? NOT_RECORDED}</dd></div>
          ))}
        </dl>}
        <h3>Checks before deciding</h3>
        {evidence.review_points.length
          ? <ul>{evidence.review_points.map(point => <li key={point}>{point}</li>)}</ul>
          : <p>Verify the recorded reference values and their dates for this project.</p>}
        {!!evidence.reference_changes?.length && <p><a href="#saved-reference-changes">
          Review reference changes
        </a></p>}
        {canEdit ? <form className="cmp-conclusion" onSubmit={(event) => {
          event.preventDefault();
          if (saving.current || !dirty || save.isPending || pending || needsReview || reloadRequired) return;
          saving.current = true;
          save.mutate(cleanDraft);
        }}>
          <label htmlFor="saved-comparison-conclusion">Specialist conclusion</label>
          <textarea id="saved-comparison-conclusion" rows={3} maxLength={COMPARISON_NOTE_LIMIT}
            aria-describedby="saved-comparison-note-length" value={draft} disabled={save.isPending || pending || reloadRequired}
            onChange={(event) => {
              setDraft(event.currentTarget.value);
              setUpdated(false);
              if (!needsReview) save.reset();
            }} />
          <small id="saved-comparison-note-length">{draft.length}/{COMPARISON_NOTE_LIMIT} characters</small>
          <div className="cmp-conclusion-actions">
            <button type="submit" className="btn-primary" disabled={!dirty || save.isPending || pending || needsReview || reloadRequired}>
              {save.isPending ? "Saving…" : "Save conclusion"}
            </button>
            {dirty && !needsReview && <button className="btn-secondary" type="button" disabled={save.isPending}
              onClick={() => { setDraft(storedNote ?? ""); setUpdated(false); save.reset(); }}>Discard draft</button>}
          </div>
          {updated && !reloadRequired && <p role="status">{storedNote ? "Conclusion saved." : "Conclusion removed."}</p>}
          {needsReview ? <ConclusionReview unconfirmed={unconfirmed} originalId={original.id} variantId={variant.id} reload={reload}
            resolve={(note, choice) => {
              clearError();
              setStoredNote(note);
              if (choice === "saved") setDraft(note ?? "");
              setUpdated(false);
              save.reset();
            }} /> : save.isError && !isSessionEnded(save.error) &&
            <p role="alert">{save.error instanceof OfflineSaveError
              ? save.error.message
              : "Could not save your conclusion. Your draft is still here."}</p>}
        </form> : storedNote && <div className="cmp-conclusion"><h3>Specialist conclusion</h3><p>{storedNote}</p></div>}
      </section>
      <div className="cmp-grid">
        <RecordCard label="Original" row={original} />
        <RecordCard label="Variant" row={variant} />
      </div>
      {probabilityNote && <p className="cmp-notice">{probabilityNote}</p>}
      <section className="card cmp-col cmp-saved-table" aria-labelledby="saved-comparison-scores">
        <h2 id="saved-comparison-scores">ESG scores</h2>
        <table aria-labelledby="saved-comparison-scores">
          <thead><tr><th scope="col">Score</th><th scope="col">Original</th><th scope="col">Variant</th>
            <th scope="col">Change</th></tr></thead>
          <tbody>{evidence.scores.map(row => (
            <tr key={row.label}><th scope="row">{row.label}</th><td>{row.original}</td><td>{row.variant}</td>
              <td>{row.change ?? "—"}</td></tr>
          ))}</tbody>
        </table>
      </section>
      <section className="card cmp-col cmp-saved-table" aria-labelledby="saved-comparison-inputs">
        <h2 id="saved-comparison-inputs">Changed inputs</h2>
        {partial && <p className="cmp-notice">Repeated inputs excluded. Check the original entries in each evaluation.</p>}
        {evidence.changes.length ? <table aria-labelledby="saved-comparison-inputs">
          <thead><tr><th scope="col">Input</th><th scope="col">Original</th><th scope="col">Variant</th></tr></thead>
          <tbody>{evidence.changes.map(row => (
            <tr key={row.label}><th scope="row">{row.label}</th><td>{row.original}</td><td>{row.variant}</td></tr>
          ))}</tbody>
        </table> : <p className="cmp-notice">{emptyChanges}</p>}
      </section>
      {evidence.reference_changes?.length ? <section className="card cmp-col cmp-saved-table" id="saved-reference-changes" aria-labelledby="saved-comparison-reference-changes">
        <h2 id="saved-comparison-reference-changes">Reference changes</h2>
        <table aria-labelledby="saved-comparison-reference-changes">
          <thead><tr><th scope="col">Indicator</th><th scope="col">Original</th><th scope="col">Variant</th></tr></thead>
          <tbody>{evidence.reference_changes.map(row => (
            <tr key={row.label}><th scope="row">{row.label}</th><td>{row.original}</td><td>{row.variant}</td></tr>
          ))}</tbody>
        </table>
        <p className="cmp-notice">These differences alone do not establish why a score changed.</p>
      </section> : null}
    </>
  );
}

export function SavedComparisonPage() {
  const { variantId } = useParams();
  const id = variantId && /^[1-9]\d*$/.test(variantId) ? Number(variantId) : null;
  const valid = id !== null && Number.isSafeInteger(id);
  const user = useAuth(s => s.user);
  const epoch = useAuth(s => s.epoch);
  const phase = useAuth(s => s.phase);
  const [editorVersion, setEditorVersion] = useState(0);
  const query = useQuery({
    queryKey: ["history", "saved-comparison", user?.user_id, epoch, id],
    enabled: valid && phase === "ready" && user !== null,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: ({ signal }) => valid ? historyApi.comparison(id, signal) : null,
  });
  const denied = query.error instanceof ApiError && [401, 403, 404].includes(query.error.status);

  return (
    <div className="cmp-page">
      <header className="cmp-hero">
        <h1 className="display">Saved comparison</h1>
        <p>Changes show the variant minus the original using the stored results.</p>
        <Link to="/history">Back to history</Link>
      </header>
      {!valid ? <p role="alert">{UNAVAILABLE}</p>
        : phase !== "ready" ? <p role="status">Loading saved comparison…</p>
        : !user ? <p role="alert"><Link to="/login">Sign in</Link> to open a saved comparison.</p>
        : query.isPaused ? <p role="status">Offline. The saved comparison will load when you reconnect.</p>
        : query.isFetching || query.isPending ? <p role="status">Loading saved comparison…</p>
        : denied || (!query.isError && !query.data) ? <p role="alert">{UNAVAILABLE}</p>
        : query.isError ? <><p role="alert">{query.error instanceof ReadTimeoutError
          ? query.error.message : "Could not load the saved comparison."}</p>
          <button type="button" className="btn-primary" onClick={() => void query.refetch()}>Retry</button></>
        : query.data && <Comparison key={user.user_id + ":" + epoch + ":" + id + ":" + editorVersion}
          comparison={query.data} reload={() => {
            void query.refetch().then(result => {
              if (result.isSuccess) setEditorVersion(version => version + 1);
            });
          }} />}
    </div>
  );
}
