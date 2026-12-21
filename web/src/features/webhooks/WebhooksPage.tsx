import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { useAuth } from "@/store/auth";
import { apiStream, ApiError, IncompleteResponseError } from "@/api/client";
import { isSessionEnded, session } from "@/lib/session";

type Subscription = { id: number; event_type: string; active: boolean; url?: string };
type Delivery = {
  id: number;
  subscription_id: number;
  event_type: string;
  status_code: number | null;
  ok: boolean;
  created_at: string;
};
const API = "/webhooks";

// Only a complete, session-bound reply can confirm a change. A failed
// read after a write is ambiguous, so never automatically replay the write.
async function readReply<T>(path: string, init: RequestInit): Promise<T> {
  const { res, epoch } = await apiStream(path, init);
  if ((res.status !== 200 && !(init.method === "POST" && res.status === 201)) ||
      res.headers.has("Content-Range") ||
      res.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    void res.body?.cancel().catch(() => undefined);
    throw new IncompleteResponseError();
  }
  const value = await res.json();
  session.assertCurrent(epoch);
  return value;
}

const validId = (id: number) => Number.isSafeInteger(id) && id > 0;
const present = (value: unknown) => typeof value === "string" && value.trim() !== "";

function subscriptions(rows: Subscription[], admin: boolean): Subscription[] {
  if (!Array.isArray(rows) || new Set(rows.map(s => s?.id)).size !== rows.length ||
      rows.some(s => !s || !validId(s.id) || typeof s.active !== "boolean" ||
        !present(s.event_type) || (admin && !present(s.url)))) throw new IncompleteResponseError();
  // Strip any extra fields before the response reaches the query cache, even
  // if an older server still includes the whole destination in a viewer list.
  return rows.map(({id, event_type, active, url}) => ({
    id, event_type, active, ...(admin ? {url} : {}),
  }));
}

// The API emits UTC timestamps with optional microseconds. Date.parse alone
// silently rolls e.g. 31 February into March and assumes local time with no zone.
function utcStamp(value: string) {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(value)) return false;
  const seconds = value.slice(0, 19);
  const instant = new Date(seconds + "Z");
  return Number.isFinite(instant.getTime()) && instant.toISOString().startsWith(seconds);
}

function deliveries(rows: Delivery[]) {
  if (!Array.isArray(rows) || new Set(rows.map(d => d?.id)).size !== rows.length) {
    throw new IncompleteResponseError();
  }
  return rows.map(row => {
    if (!row || !validId(row.id) || !validId(row.subscription_id) ||
        !present(row.event_type) || !utcStamp(row.created_at)) throw new IncompleteResponseError();
    const {id, subscription_id, event_type, status_code: code, ok, created_at} = row;
    if ((code !== null && (!Number.isInteger(code) || code < 100 || code > 599)) ||
        ok !== (code !== null && code >= 200 && code < 300)) throw new IncompleteResponseError();
    return {id, subscription_id, event_type, status_code: code, ok, created_at};
  });
}

function failureText(e: unknown, fallback: string): string {
  if (!(e instanceof ApiError)) return fallback;
  if (e.status === 401) return "Sign in again to continue.";
  if (e.status === 403) return "Administrator access is required.";
  if (e.status === 404) return "Subscription not found. Refresh the list.";
  if (e.status === 422) return "Check the destination. Use a valid HTTPS URL.";
  return fallback + " (HTTP " + e.status + ")";
}

/**
 * What a list shows before the server has answered: loading, or a failure.
 * Neither is "none", so neither may read as an empty list.
 */
function NoAnswer({ what, failed }: { what: string; failed: boolean }) {
  return (
    <p style={{color:"var(--muted)"}}>
      {failed ? `${what} unavailable: the request failed.` : `Loading ${what.toLowerCase()}…`}
    </p>
  );
}

export default function WebhooksPage() {
  const user = useAuth(s => s.user);
  const epoch = useAuth(s => s.epoch);
  const expired = useAuth(s => s.notice === "expired");
  if (!user) return <section className="shell-access">
    <div className="eyebrow">Drift notifications</div>
    <h1 className="display">Webhook subscriptions</h1>
    {expired && <p role="alert">Sign in again to continue.</p>}
    <p>Review notification status. Destination addresses and delivery records are available to administrators.</p>
    <a href="/login?next=%2Fwebhooks">Sign in to view webhook subscriptions →</a>
  </section>;
  const scope = [epoch, user.user_id, user.role].join("/");
  return <Subscriptions key={scope} scope={scope} admin={user.role === "admin"} />;
}

function Subscriptions({ admin, scope }: { admin: boolean; scope: string }) {
  const qc = useQueryClient();
  const [pending, setPending] = useState(false);
  const sending = useRef(false);
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState<string|null>(null);
  const [uncertain, setUncertain] = useState(false);
  const [problem, setProblem] = useState<string|null>(null);
  // The secret lives only in this component: a session change unmounts it, and
  // an answer that arrives after that is refused by the transport.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // `data` stays undefined until the server answers. Defaulting it to [] made
  // "no answer yet" and "the server has none" the same empty list, so a request
  // still in flight, or one that failed, printed "No subscriptions yet".
  const subsQuery = useQuery({
    queryKey: ["webhooks", scope, "subscriptions"],
    gcTime: 0,
    queryFn: async ({ signal }) => subscriptions(await readReply<Subscription[]>(API, { signal }), admin),
  });
  const delsQuery = useQuery({
    queryKey: ["webhooks", scope, "deliveries"],
    gcTime: 0,
    enabled: admin,
    queryFn: async ({ signal }) => deliveries(await readReply<Delivery[]>(API + "/deliveries", { signal })),
  });
  const subsError = subsQuery.error;
  const delsError = admin ? delsQuery.error : null;
  const subs = subsError ? undefined : subsQuery.data;
  const dels = delsError ? undefined : delsQuery.data;
  const reload = () => qc.invalidateQueries({ queryKey: ["webhooks", scope] });

  const reportFailure = (e: unknown, action: "Creation" | "Deletion") => {
    if (e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 408) {
      setProblem(failureText(e, action + " refused"));
      return;
    }
    setUncertain(true);
    setProblem(failureText(e, action + " unconfirmed. Refresh subscriptions and check the list before trying again."));
  };

  const refresh = async () => {
    const result = await subsQuery.refetch();
    if (mounted.current && result.isSuccess) {
      setUncertain(false);
      setProblem(null);
    }
  };

  // An empty list and a failed request look identical on screen, which is the
  // same fault in a different place -- so a failure says so.
  const loadProblem = subsError || delsError
    ? ((subsError instanceof ApiError && subsError.status === 401) ||
       (delsError instanceof ApiError && delsError.status === 401)
        ? "Sign in to view webhook subscriptions"
        : failureText(subsError ?? delsError, subsError
          ? "Subscriptions could not be verified."
          : "Deliveries could not be verified. Check the HTTP results and UTC timestamps."))
    : null;

  const add = async () => {
    if (!admin || sending.current || uncertain || !url.trim()) return;
    sending.current = true;
    setPending(true);
    setProblem(null);
    setSecret(null);
    try {
      const d = await readReply<Subscription & {url: string; secret: string}>(API, { method:"POST",
        body: JSON.stringify({ url: url.trim(), event_type:"drift" }) });
      if (!mounted.current) return;
      subscriptions([d], true);
      if (d.event_type !== "drift" || !d.active || new URL(d.url).href !== new URL(url.trim()).href ||
          typeof d.secret !== "string" || !d.secret.trim()) throw new IncompleteResponseError();
      setSecret(d.secret);
      setUrl("");
      reload();
    } catch (e) {
      if (isSessionEnded(e) || !mounted.current) return;
      reportFailure(e, "Creation");
    } finally {
      sending.current = false;
      if (mounted.current) setPending(false);
    }
  };
  const del = async (id:number) => {
    if (!admin || sending.current || uncertain || subsError) return;
    if (!window.confirm("Delete subscription #" + id + "? Alerts to this destination will stop.")) return;
    sending.current = true;
    setPending(true);
    setProblem(null);
    setSecret(null);
    try {
      const reply = await readReply<{deleted: number}>(`${API}/${id}`, { method:"DELETE" });
      if (reply?.deleted !== id) throw new IncompleteResponseError();
      if (mounted.current) reload();
    } catch (e) {
      if (isSessionEnded(e) || !mounted.current) return;
      reportFailure(e, "Deletion");
    } finally {
      sending.current = false;
      if (mounted.current) setPending(false);
    }
  };

  return (
    <div className="webhooks-page">
      <div className="eyebrow">Model monitoring · Drift alerts</div>
      <h1>Webhook Subscriptions</h1>
      {admin ? <>
        <p>Send model drift alerts to an HTTPS endpoint. Save the signing secret when you subscribe.</p>
        <form className="wh-form" onSubmit={event => { event.preventDefault(); void add(); }}>
          <label htmlFor="wh-url">Webhook destination</label>
          <input id="wh-url" autoComplete="off" disabled={pending} value={url}
            onChange={event => setUrl(event.target.value)} placeholder="https://your-endpoint.com/hook" />
          <button type="submit" className="btn-primary" disabled={!url.trim() || pending || uncertain}>Subscribe</button>
        </form>
      </> : <p>Read only. Only administrators can see destination addresses and delivery records.</p>}
      {admin && secret && <div className="wh-receipt" role="status">
        <p>Secret (save it, shown once): <code>{secret}</code></p>
        <button type="button" className="btn-secondary" onClick={() => setSecret(null)}>Hide secret</button>
      </div>}
      {problem && <p role="alert">{problem}</p>}
      {admin && (uncertain || subsError || problem) && <button type="button" className="btn-secondary"
        disabled={pending || subsQuery.isFetching} onClick={refresh}>Refresh subscriptions</button>}
      {loadProblem && <p role="alert">Could not load webhooks: {loadProblem}</p>}

      <section aria-labelledby="wh-subs">
        <h2 id="wh-subs">Subscriptions</h2>
        {subs === undefined ? <NoAnswer what="Subscriptions" failed={!!subsError} /> :
          subs.length === 0 ? <p>No subscriptions yet</p> :
          <table aria-labelledby="wh-subs">
            <thead><tr><th>Subscription</th>{admin && <th>Destination</th>}<th>Event</th><th>Status</th>{admin && <th>Action</th>}</tr></thead>
            <tbody>{subs.map(s => (
              <tr key={s.id}>
                <td data-label="Subscription">#{s.id}</td>
                {admin && <td data-label="Destination"><span>{s.url}</span></td>}
                <td data-label="Event">{s.event_type}</td>
                <td data-label="Status">{s.active ? "Active" : "Inactive"}</td>
                {admin && <td data-label="Action"><button type="button" className="wh-delete"
                  disabled={pending || uncertain || Boolean(subsError)} title={"Delete subscription #" + s.id}
                  onClick={() => del(s.id)}>delete</button></td>}
              </tr>
            ))}</tbody>
          </table>}
      </section>

      {admin && <section aria-labelledby="wh-recent">
        <h2 id="wh-recent">Recent deliveries</h2>
        <p>An HTTP success confirms that the endpoint accepted the request. It cannot confirm that a person read the alert.</p>
        {delsError && <button type="button" className="btn-secondary" disabled={delsQuery.isFetching}
          onClick={() => void delsQuery.refetch()}>Refresh deliveries</button>}
        {dels === undefined ? <NoAnswer what="Deliveries" failed={!!delsError} /> :
          dels.length === 0 ? <p>No deliveries yet</p> :
          <table aria-labelledby="wh-recent">
            <thead><tr><th>Subscription</th><th>Event</th><th>HTTP</th><th>Result</th><th>Time</th></tr></thead>
            <tbody>{dels.map(d => (
              <tr key={d.id}>
                <td data-label="Subscription">#{d.subscription_id}</td>
                <td data-label="Event">{d.event_type}</td>
                <td data-label="HTTP">{d.status_code ?? "—"}</td>
                <td data-label="Result"><span className="wh-result" data-ok={d.ok}>
                  {d.status_code === null ? "No HTTP status" : d.ok ? "HTTP accepted" : "HTTP rejected"}
                </span></td>
                <td data-label="Time"><time dateTime={d.created_at}>{d.created_at.slice(0, 19).replace("T", " ")} UTC</time></td>
              </tr>
            ))}</tbody>
          </table>}
      </section>}
    </div>
  );
}
