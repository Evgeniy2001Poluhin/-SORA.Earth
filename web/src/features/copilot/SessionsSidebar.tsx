import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { copilotApi } from "../../api/endpoints/copilot";
import { useAuth } from "@/store/auth";
import { ApiError } from "../../api/client";

interface Props {
  currentId: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
  disabled?: boolean;
  onDeleting?: (pending: boolean) => void;
  onDeleted?: (id: string) => void;
  tick?: number;
  refreshToken?: number;
}

const LS_KEY = "copilot.sidebar.collapsed";

/** The request succeeded but the body had no `sessions` list. That is a failed
 *  read, not an empty history (F078): "No chats yet" would be a false answer. */
class SessionsUnreadableError extends Error {
  constructor() {
    super("sessions response carried no sessions array");
    this.name = "SessionsUnreadableError";
  }
}

export function SessionsSidebar({ currentId, onSelect, onNew, disabled, onDeleted, onDeleting, tick = 0, refreshToken = 0 }: Props) {
  const qc = useQueryClient();
  const accountId = useAuth(s => s.user?.user_id);
  const epoch = useAuth(s => s.epoch);
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try { return localStorage.getItem(LS_KEY) === "1"; } catch { return false; }
  });

  const toggle = () => {
    setCollapsed((c) => {
      const next = !c;
      try { localStorage.setItem(LS_KEY, next ? "1" : "0"); } catch { /* not fatal */ }
      return next;
    });
  };

  // Session list is server state; tick/refreshToken are cache-busting inputs.
  const query = useQuery({
    queryKey: ["copilot-sessions", accountId, epoch, tick, refreshToken],
    queryFn: async () => {
      const body = await copilotApi.listSessions();
      if (!body || !Array.isArray(body.sessions) ||
          body.sessions.some(s => !s || typeof s.id !== "string" || !s.id.trim() ||
            (s.title != null && typeof s.title !== "string")) ||
          new Set(body.sessions.map(s => s.id)).size !== body.sessions.length) {
        throw new SessionsUnreadableError();
      }
      return body.sessions;
    },
  });
  const sessions = query.data ?? [];
  const loading = query.isPending;

  const [deleting, setDeleting] = useState(false);
  const [deleteFailed, setDeleteFailed] = useState(false);
  const locked = Boolean(disabled || deleting);
  const handleDelete = async (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    if (!confirm("Delete this chat?")) return;
    setDeleting(true);
    onDeleting?.(true);
    setDeleteFailed(false);
    try {
      const result = await copilotApi.deleteSession(id);
      if (result?.deleted !== true || result.id !== id) throw new Error();
      onDeleted?.(id);
      await qc.invalidateQueries({ queryKey: ["copilot-sessions", accountId, epoch] });
    } catch {
      setDeleteFailed(true);
    } finally {
      setDeleting(false);
      onDeleting?.(false);
    }
  };

  // Date.now() during render is impure; hold the clock in state and advance it
  // on an interval so relative timestamps still refresh.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);

  const fmtTime = (raw: number | string) => {
    const ms = typeof raw === "number" ? raw : Date.parse(raw);
    if (!Number.isFinite(ms) || ms < 0 || ms > now + 60000) return "Time unknown";
    const diff = now - ms;
    const m = Math.floor(diff / 60000);
    if (m < 1) return "just now";
    if (m < 60) return m + "m";
    const h = Math.floor(m / 60);
    if (h < 24) return h + "h";
    return Math.floor(h / 24) + "d";
  };

  if (collapsed) {
    return (
      <aside className="sessions-sidebar sessions-sidebar--collapsed">
        <button className="sessions-toggle" onClick={toggle} title="Show chats" aria-label="Show chats">
          <span className="sessions-toggle-icon">›</span>
        </button>
      </aside>
    );
  }

  return (
    <aside className="sessions-sidebar">
      <div className="sessions-header">
        <span className="sessions-title">Chats</span>
        <div className="sessions-actions">
          <button className="sessions-new" disabled={locked} onClick={onNew} title="New chat" aria-label="New chat">+</button>
          <button className="sessions-toggle" onClick={toggle} title="Hide chats" aria-label="Hide chats">
            <span className="sessions-toggle-icon">‹</span>
          </button>
        </div>
      </div>
      {deleteFailed && <div role="alert" className="cp-error">Deletion unconfirmed. Refresh the list before trying again.</div>}
      {(query.isError || deleteFailed) && <button type="button" className="sessions-refresh"
        disabled={locked || query.isFetching} onClick={() => {
          void query.refetch().then(reply => { if (!reply.isError) setDeleteFailed(false); });
        }}>Refresh chats</button>}
      <div className="sessions-list">
        {loading && sessions.length === 0 ? (
          <div className="sessions-empty">Loading…</div>
        ) : query.isError && sessions.length === 0 ? (
          // A 401 means the user is not signed in (#334): show a sign-in prompt.
          // A failed read is not an empty history (#236): "No chats yet" here
          // told the user their chats were gone when they could not be listed.
          <div className="sessions-empty">
            {query.error instanceof ApiError && query.error.status === 401
              ? "Sign in to see your chats"
              : query.error instanceof SessionsUnreadableError
              ? "Could not read sessions"
              : "Could not load chats"}
          </div>
        ) : sessions.length === 0 ? (
          <div className="sessions-empty">No chats yet</div>
        ) : (
          sessions.map((s) => (
            <div
              key={s.id}
              className={"sessions-row" + (s.id === currentId ? " is-active" : "")}
            >
              <button type="button" className="sessions-row-main" disabled={locked}
                aria-pressed={s.id === currentId} onClick={() => onSelect(s.id)}>
                <span className="sessions-row-title">{s.title || "Untitled"}</span>
                <span className="sessions-row-meta">{fmtTime(s.updated_at)}</span>
              </button>
              <button
                className="sessions-del" disabled={locked}
                onClick={(e) => handleDelete(e, s.id)}
                title="Delete"
                aria-label="Delete chat"
              >{String.fromCharCode(215)}</button>
            </div>
          ))
        )}
      </div>
    </aside>
  );
}
