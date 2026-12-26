/**
 * The role rule shared by the menu and the route guard (app/access.ts), and
 * where a sign-in lands.
 *
 * Hiding a menu entry is not a guard: /copilot typed into the address bar used
 * to mount the Co-Pilot page for a specialist, and its stream went out without
 * a Bearer, so the server could not refuse it either. And every sign-in went to
 * /mlops, whatever the role.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("@/api/mock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/mock")>();
  return { ...actual, isMock: false };
});
vi.mock("../components/ModelBadge", () => ({ ModelBadge: () => null }));
vi.mock("./OnboardingTour", () => ({ default: () => null }));

import { App } from "./App";
import { canOpen, landingPath, navFor, safeReturnTo, saveAccess } from "./access";
import { callsOf } from "@/test/http";
import { ADMIN, ANALYST, SPECIALIST_A, jsonResponse, renderApp, routeFetch, seedSession } from "@/test/utils";

vi.setConfig({ testTimeout: 15_000 });

describe("the rule", () => {
  it("refuses Co-Pilot to a specialist only", () => {
    expect(canOpen("/copilot", SPECIALIST_A)).toBe(false);
    expect(canOpen("/copilot?x=1", SPECIALIST_A)).toBe(false);
    expect(canOpen("/copilot", ANALYST)).toBe(true);
    expect(canOpen("/copilot", ADMIN)).toBe(true);
    expect(canOpen("/copilot", null)).toBe(true);
    expect(canOpen("/history", SPECIALIST_A)).toBe(true);
    expect(canOpen("/evaluate", SPECIALIST_A)).toBe(true);
  });

  it("builds the menu from the same rule", () => {
    const menu = navFor(SPECIALIST_A).map((n) => n.to);
    expect(menu).not.toContain("/copilot");
    expect(menu).toEqual(expect.arrayContaining(["/evaluate", "/history"]));
  });

  it("lets specialist and admin save, and nobody else", () => {
    expect(saveAccess(SPECIALIST_A)).toBe("allowed");
    expect(saveAccess(ADMIN)).toBe("allowed");
    expect(saveAccess(ANALYST)).toBe("forbidden");
    expect(saveAccess(null)).toBe("anonymous");
  });

  it("sends a specialist to their history, and others to a safe return path or their start", () => {
    expect(landingPath(SPECIALIST_A, "/evaluate")).toBe("/history");
    expect(landingPath(ADMIN, null)).toBe("/mlops");
    expect(landingPath(ANALYST, null)).toBe("/");
    expect(landingPath(ANALYST, "/drift?x=1")).toBe("/drift?x=1");
    expect(landingPath(ANALYST, "//evil.example/")).toBe("/");
    expect(landingPath(ANALYST, "https://evil.example/")).toBe("/");
    expect(landingPath(ANALYST, "/login")).toBe("/");
    for (const path of ["/Login/", "/x/../login", "/x/..//LOGIN/?next=%2Fhistory"]) {
      expect(safeReturnTo(path)).toBeNull();
      expect(landingPath(ANALYST, path)).toBe("/");
    }
    expect(safeReturnTo("/\\evil.example")).toBeNull();
  });
});

describe("the route guard", () => {
  it("offers a guest a sign-in path instead of requesting private history", async () => {
    const stub = routeFetch([], () => jsonResponse({}));
    renderApp("/history", <App />);
    expect(await screen.findByRole("link", { name: /Sign in to open history/ })).toHaveAttribute("href", "/login?next=%2Fhistory");
    expect(callsOf(stub).some(c => c.url.includes("/history"))).toBe(false);
  });

  it("refuses /copilot to a specialist before the page mounts or sends anything", async () => {
    const stub = routeFetch([], () => jsonResponse({}));
    seedSession(SPECIALIST_A, "tok-a");
    renderApp("/copilot", <App />);

    expect(await screen.findByText("Not available for your role")).toBeInTheDocument();
    expect(screen.queryByText(/Why this/)).not.toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(callsOf(stub).some((c) => c.url.includes("/copilot") || c.url.includes("/predict/explain"))).toBe(false);
  });

  it("still opens /copilot for an analyst", async () => {
    routeFetch([], () => jsonResponse({ sessions: [] }));
    seedSession(ANALYST, "tok-ana");
    renderApp("/copilot", <App />);
    // The analyst reaches the actual lazy page, unlike a refused route.
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(await screen.findByText(/Why this/)).toBeInTheDocument();
  });
});

describe("signing in", () => {
  it.each([
    [401, "Could not sign in. Check your username and password."],
    [429, "Too many sign-in attempts. Wait before trying again."],
    [503, "Sign-in is unavailable. Try again later."],
  ] as const)("gives a safe next step for %s without echoing the response", async (status, message) => {
    const fetch = routeFetch([
      ["POST", "/api/v1/auth/login-json", () => jsonResponse({ detail: "internal diagnostic" }, status)],
    ], () => jsonResponse({}));
    renderApp("/login", <App />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Username"), "spec-a");
    await user.type(screen.getByLabelText("Password"), "test-only{Enter}");
    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.queryByText(/internal diagnostic|API \d+/)).toBeNull();
    expect(screen.getByLabelText("Password")).toHaveValue("");
    expect(callsOf(fetch).filter(call => call.method === "POST")).toHaveLength(1);
  });

  it("uses a text field for the username and requires a nonblank account", async () => {
    renderApp("/login", <App />);
    const user = userEvent.setup();
    const username = screen.getByLabelText("Username");
    expect(username).not.toHaveClass("preset-btn");
    await user.type(username, "  ");
    await user.type(screen.getByLabelText("Password"), "test-only");
    expect(screen.getByRole("button", { name: "Sign in" })).toBeDisabled();
  });

  it("takes a specialist to their history, not to MLOps", async () => {
    routeFetch(
      [
        ["POST", "/api/v1/auth/login-json", () => jsonResponse({ access_token: "tok-a", refresh_token: "r", token_type: "bearer", expires_in: 1 })],
        ["GET", "/api/v1/auth/me", () => jsonResponse(SPECIALIST_A)],
        ["GET", /^\/api\/v1\/history\?/, () => jsonResponse({ items: [], total: 0, limit: 20, offset: 0 })],
      ],
      () => jsonResponse({}),
    );
    renderApp("/login?next=%2Fmlops", <App />);

    const user = userEvent.setup();
    // No account is offered in the form.
    expect(screen.getByLabelText("Username")).toHaveValue("");
    expect(screen.getByLabelText("Password")).toHaveValue("");
    await user.type(screen.getByLabelText("Username"), "spec-a");
    await user.type(screen.getByLabelText("Password"), "pw");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    await waitFor(() => expect(screen.getByRole("heading", { name: "My evaluations" })).toBeInTheDocument());
    expect(screen.queryByText(/Retrain/i)).not.toBeInTheDocument();
  });
});

describe("closed pilot edge routes", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(["/drift", "/webhooks", "/mlops"])("does not offer or load %s when its API is disabled", async path => {
    vi.stubEnv("VITE_CLOSED_PILOT", "1");
    for (const actor of [SPECIALIST_A, ADMIN, ANALYST, null]) {
      expect(navFor(actor).map(item => item.to)).not.toContain(path);
      expect(canOpen(path + "?view=details", actor)).toBe(false);
      expect(canOpen("/status", actor)).toBe(true);
    }
    const stub = routeFetch([], () => jsonResponse({}));
    seedSession(ADMIN, "test-admin");
    renderApp(path, <App />);
    const section = await screen.findByRole("region", {name: "Closed pilot workspace"});
    expect(section.querySelector('a[href="/history"]')).toBeTruthy();
    expect(section.querySelector('a[href="/status"]')).toBeTruthy();
    expect(callsOf(stub).some(c => /\/api\/v1\/(mlops|webhooks|model|infra|cache|metrics)\b/.test(c.url))).toBe(false);
  });

  it("preserves ordinary routes and the admin's existing landing URL", () => {
    vi.stubEnv("VITE_CLOSED_PILOT", "0");
    expect(navFor(ADMIN).map(item => item.to)).toEqual(expect.arrayContaining(["/webhooks", "/mlops", "/drift"]));
    vi.stubEnv("VITE_CLOSED_PILOT", "1");
    expect(landingPath(ADMIN, null)).toBe("/mlops");
    expect(landingPath(SPECIALIST_A, null)).toBe("/history");
    expect(landingPath(ANALYST, "/drift")).toBe("/");
  });
});
