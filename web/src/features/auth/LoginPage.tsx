import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { useAuth } from "@/store/auth";
import { ApiError } from "@/api/client";
import { isSessionEnded } from "@/lib/session";

// Never put an API response body or transport exception in the login toast.
function signInMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401) return "Could not sign in. Check your username and password.";
    if (error.status === 429) return "Too many sign-in attempts. Wait before trying again.";
  }
  return "Sign-in is unavailable. Try again later.";
}

const fieldStyle = {
  minWidth: 0, width: "100%", padding: 12, fontSize: 16,
  background: "var(--input-bg)", color: "var(--text)",
  border: "1px solid var(--input-border)", borderRadius: 8,
};

/**
 * Sign in, or switch account. Either way the previous session ends first
 * (store/auth.ts): this page unmounts with it, and the store sends the new
 * session where it belongs once /auth/me has said who it is.
 */
export function LoginPage() {
  const [u, setU] = useState("");
  const [p, setP] = useState("");
  const [params] = useSearchParams();
  const login = useAuth((s) => s.login);
  const current = useAuth((s) => s.user);
  const next = params.get("next");
  const ready = u.trim().length > 0 && p.length > 0;

  return (
    <div className="card-body" style={{ padding: 32, maxWidth: 420, margin: "0 auto" }}>
      <div className="eyebrow" style={{ marginBottom: 8 }}>Authentication</div>
      <h1 className="display" style={{ fontSize: 32, margin: "0 0 24px" }}>
        {current ? "Switch account" : "Sign in"}
      </h1>
      {current && (
        <p style={{ color: "var(--muted)", fontSize: 13, marginBottom: 16 }}>
          Signed in as {current.username}. Signing in as another account signs this one out first.
        </p>
      )}
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (!ready) return;
          try {
            const me = await login(u, p, next);
            toast.success("Welcome, " + me.username);
          } catch (err) {
            if (isSessionEnded(err)) return;
            toast.error(signInMessage(err));
          }
        }}
        style={{ display: "grid", gap: 12 }}
      >
        <label style={{ display: "grid", gap: 4 }}>
          <span style={{ fontSize: 11, color: "var(--muted)", textTransform: "uppercase", letterSpacing: "0.08em" }}>Username</span>
          <input autoComplete="username" value={u} onChange={(e) => setU(e.target.value)} style={fieldStyle} />
        </label>
        <label style={{ display: "grid", gap: 4 }}>
          <span style={{ fontSize: 11, color: "var(--muted)", textTransform: "uppercase", letterSpacing: "0.08em" }}>Password</span>
          <input type="password" autoComplete="current-password" value={p} onChange={(e) => setP(e.target.value)} style={fieldStyle} />
        </label>
        <button type="submit" disabled={!ready} style={{
          marginTop: 8, padding: 12, background: "var(--planet)", color: "var(--bg-2)",
          fontWeight: 600, border: "none", borderRadius: 8,
          opacity: ready ? 1 : 0.6, cursor: ready ? "pointer" : "not-allowed",
        }}>
          Sign in
        </button>
      </form>
    </div>
  );
}
