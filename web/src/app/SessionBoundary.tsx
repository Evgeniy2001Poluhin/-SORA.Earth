import { Fragment, useEffect, useLayoutEffect, useRef, type PropsWithChildren } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "@/store/auth";
import { signInTarget } from "./access";

/**
 * Everything user-facing mounts inside this, keyed by the session epoch.
 *
 * While the stored token is being checked, or one session is ending and the
 * next is not yet published, nothing below is mounted: no page can render the
 * previous account's data for even one frame, and no protected request can
 * start before the account is known. When the next session is ready the whole
 * tree mounts fresh, so forms, results, snapshots, chats and secrets from the
 * previous one are gone with their components.
 */
export function SessionBoundary({ children }: PropsWithChildren) {
  const phase = useAuth((s) => s.phase);
  const epoch = useAuth((s) => s.epoch);
  const redirect = useAuth((s) => s.redirect);
  const notice = useAuth((s) => s.notice);
  const consumeRedirect = useAuth((s) => s.consumeRedirect);
  const navigate = useNavigate();
  const { pathname, search, key } = useLocation();
  const redirectFrom = useRef<{ epoch: number; key: string } | null>(null);
  const expiredNotice = useRef<HTMLDivElement>(null);

  // The app scrolls inside #root. On expiry a previous page can leave the
  // recovery link above the viewport even when window.scrollY is zero.
  // Run once on session transition, not when navigating the public pages.
  useLayoutEffect(() => {
    const panel = expiredNotice.current;
    if (phase !== "ready" || notice !== "expired" || !panel) return;
    panel.scrollIntoView?.({ block: "start", behavior: "instant" });
    panel.querySelector("a")?.focus({ preventScroll: true });
  }, [epoch, phase, notice]);

  // Don't mount the previous route with a new user's credentials. Router
  // replacement can be deferred, even when both accounts land on /history.
  // Wait for the new entry key before allowing any page queries to start.
  useEffect(() => {
    if (phase !== "ready" || !redirect) return;
    if (redirectFrom.current?.epoch !== epoch) {
      redirectFrom.current = { epoch, key };
      navigate(redirect, { replace: true });
    } else if (redirectFrom.current.key !== key) {
      consumeRedirect();
    }
  }, [phase, redirect, epoch, key, consumeRedirect, navigate]);

  if (phase === "hydrating" || phase === "transitioning" || (phase === "ready" && redirect)) {
    return (
      <div className="session-wait" role="status" style={waitStyle}>
        {phase === "hydrating" ? "Checking your session…" : "Switching session…"}
      </div>
    );
  }
  if (phase === "unverified") return <Unverified />;

  const login = signInTarget(pathname, search);
  return (
    <Fragment key={epoch}>
      {notice === "expired" && (
        <div ref={expiredNotice} className="session-notice" role="alert" style={noticeStyle}>
          Your session has expired. Sign in again.{" "}
          {login && (
            <Link to={login.to} replace={login.replace} style={recoveryStyle}>Sign in</Link>
          )}
        </div>
      )}
      {children}
    </Fragment>
  );
}

function Unverified() {
  const hydrate = useAuth((s) => s.hydrate);
  const logout = useAuth((s) => s.logout);
  return (
    <div className="session-wait" role="alert" style={waitStyle}>
      <p>Your session could not be checked: the service is unavailable.</p>
      <div style={{ display: "flex", gap: 12, justifyContent: "center" }}>
        <button type="button" onClick={() => void hydrate()}>Try again</button>
        <button type="button" onClick={() => void logout()}>Sign out</button>
      </div>
    </div>
  );
}

const waitStyle = {
  display: "grid", placeItems: "center", gap: 12, minHeight: 480,
  color: "var(--muted)", fontSize: 13, fontFamily: "var(--f-mono)",
} as const;

const recoveryStyle = {
  display: "inline-flex", alignItems: "center", minHeight: 44, padding: "0 16px",
  border: "1px solid currentColor", borderRadius: 8, color: "var(--planet)",
  fontWeight: 600, whiteSpace: "nowrap",
} as const;

const noticeStyle = {
  display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "center", gap: "6px 16px",
  padding: "8px 16px", background: "var(--bg-2)", color: "var(--text)",
  borderBottom: "1px solid var(--line)", fontSize: 13,
} as const;
