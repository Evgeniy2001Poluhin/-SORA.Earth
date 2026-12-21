import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { useAuth } from "@/store/auth";
import { apiStream, ApiError, IncompleteResponseError } from "@/api/client";
import { isSessionEnded, session } from "@/lib/session";

type Sub = { id:number; url:string; event_type:string; active:boolean; created_at:string };
type Del = { id:number; subscription_id:number; event_type:string; status_code:number; ok:boolean; error:string; created_at:string };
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

function checkSubscriptions(rows: Sub[]): Sub[] {
  if (!Array.isArray(rows) || new Set(rows.map(s => s?.id)).size !== rows.length ||
      rows.some(s => !s || !Number.isSafeInteger(s.id) || s.id <= 0 ||
        typeof s.url !== "string" || !s.url.trim() || typeof s.active !== "boolean" ||
        typeof s.event_type !== "string" || !s.event_type.trim())) throw new IncompleteResponseError();
  return rows;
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
  const expired = useAuth(s => s.notice === "expired");
  if (!user) return <section className="shell-access">
    <div className="eyebrow">Drift notifications</div>
    <h1 className="display">Webhook subscriptions</h1>
    {expired && <p role="alert">Sign in again to continue.</p>}
    <p>View where model monitoring alerts are sent. Only administrators can change destinations.</p>
    <a href="/login?next=%2Fwebhooks">Sign in to view webhook subscriptions →</a>
  </section>;
  return <Subscriptions key={user.user_id} admin={user.role === "admin"} />;
}

function Subscriptions({ admin }: { admin: boolean }) {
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
  const subsQuery = useQuery<Sub[]>({
    queryKey: ["webhooks", "subscriptions"],
    // The shared transport: a non-2xx is an ApiError, never a body read as data.
    queryFn: async ({ signal }) => checkSubscriptions(await readReply<Sub[]>(API, { signal })),
  });
  const delsQuery = useQuery<Del[]>({
    queryKey: ["webhooks", "deliveries"],
    enabled: admin,
    queryFn: ({ signal }) => readReply<Del[]>(API + "/deliveries", { signal }),
  });
  const subs = subsQuery.data;
  const dels = Array.isArray(delsQuery.data) && delsQuery.data.every(d => d && Number.isSafeInteger(d.id) && Number.isSafeInteger(d.subscription_id) && typeof d.event_type === "string" && typeof d.ok === "boolean" && Number.isFinite(Date.parse(d.created_at)) && (d.status_code == null || Number.isInteger(d.status_code))) ? delsQuery.data : undefined;
  const subsError = subsQuery.error ?? (subsQuery.isSuccess && !subs ? new Error() : null);
  const delsError = admin ? delsQuery.error ?? (delsQuery.isSuccess && !dels ? new Error() : null) : null;

  const reload = () => qc.invalidateQueries({ queryKey: ["webhooks"] });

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
        : failureText(subsError ?? delsError, "could not load webhooks"))
    : null;

  const add = async () => {
    if (!admin || sending.current || uncertain || !url.trim()) return;
    sending.current = true;
    setPending(true);
    setProblem(null);
    setSecret(null);
    try {
      const d = await readReply<Sub & {secret: string}>(API, { method:"POST",
        body: JSON.stringify({ url: url.trim(), event_type:"drift" }) });
      if (!mounted.current) return;
      checkSubscriptions([d]);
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
    <div className="webhooks-page" style={{padding:24}}>
      <div className="eyebrow">B2B • Drift Event Webhooks</div>
      <h1>Webhook Subscriptions</h1>
      {admin ? <div style={{display:"flex",gap:8,margin:"16px 0",flexWrap:"wrap"}}>
        <input aria-label="Webhook destination" disabled={pending} value={url} onChange={e=>setUrl(e.target.value)} placeholder="https://your-endpoint.com/hook"
          style={{flex:"1 1 200px",minWidth:0,padding:10,borderRadius:8,background:"var(--bg)",color:"var(--text)",border:"1px solid var(--line-2)"}}/>
        <button className="btn-primary" onClick={add} disabled={!url.trim() || pending || uncertain}>Subscribe</button>
      </div> : <p>Read only. An administrator can manage destinations and review recent deliveries.</p>}
      {admin && secret && <p style={{color:"var(--planet)",fontSize:13}}>Secret (save it, shown once): <code>{secret}</code></p>}
      {problem && <p role="alert" style={{color:"var(--danger, #ef6666)",fontSize:13}}>{problem}</p>}
      {admin && (uncertain || subsError || problem) && <button type="button" className="btn-secondary"
        disabled={pending || subsQuery.isFetching} onClick={refresh}>Refresh subscriptions</button>}
      {loadProblem && <p role="alert" style={{color:"var(--danger, #ef6666)",fontSize:13}}>Could not load webhooks: {loadProblem}</p>}

      <h3>Active subscriptions</h3>
      {subs === undefined ? <NoAnswer what="Subscriptions" failed={!!subsError} /> :
       subs.length===0 ? <p style={{color:"var(--muted)"}}>No subscriptions yet</p> :
        <table style={{width:"100%",fontSize:13}}><thead><tr><th>URL</th><th>Event</th><th>Active</th><th></th></tr></thead>
        <tbody>{subs.map(s=>(<tr key={s.id}><td>{s.url}</td><td>{s.event_type}</td><td>{s.active?"yes":"no"}</td>
          <td>{admin && <button disabled={pending || uncertain || Boolean(subsError)} title={"Delete subscription #" + s.id} onClick={()=>del(s.id)} style={{color:"var(--danger, #ef6666)",background:"none",border:"none",cursor:"pointer"}}>delete</button>}</td></tr>))}</tbody></table>}

      {admin && <div style={{overflowX:"auto"}}><h3 style={{marginTop:24}}>Recent deliveries</h3>
      {dels === undefined ? <NoAnswer what="Deliveries" failed={!!delsError} /> :
       dels.length===0 ? <p style={{color:"var(--muted)"}}>No deliveries yet</p> :
        <table style={{width:"100%",fontSize:13}}><thead><tr><th>Sub</th><th>Event</th><th>Status</th><th>OK</th><th>When</th></tr></thead>
        <tbody>{dels.map(d=>(<tr key={d.id}><td>{d.subscription_id}</td><td>{d.event_type}</td>
          <td>{d.status_code??"—"}</td><td>{d.ok?"✓":"✗"}</td><td>{new Date(d.created_at).toLocaleString()}</td></tr>))}</tbody></table>}</div>}
    </div>
  );
}
