/**
 * The What-If sweep is twelve /evaluate requests in a row, and it belongs to
 * the session and the component that started it.
 *
 * It caught every error and carried on. With the real store and transport: a
 * 401 on one point ended the session, and the remaining points went out with
 * no Bearer -- A's payload, sent anonymously. After a switch to B they went out
 * with B's token. Unmounting did not stop it either.
 *
 * Point 2 of each sweep is held open; the test then acts and releases it, and
 * waits for the sweep to finish (or not) by watching the button, not a timer.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager } from "@tanstack/react-query";

vi.mock("@/api/mock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/mock")>();
  return { ...actual, isMock: false };
});

import { WhatIf } from "./WhatIf";
import { useAuth } from "@/store/auth";
import { callsOf } from "@/test/http";
import {
  SPECIALIST_A, SPECIALIST_B, deferred, jsonResponse, renderWithQuery, routeFetch, seedSession, stubChartLayout,
} from "@/test/utils";

// The first test pays for importing recharts; under a loaded parallel run that
// can approach the 5 s default.
vi.setConfig({ testTimeout: 15_000 });

const FORM = {
  project_name: "Solar Farm", country: "Sweden", budget_usd: 150000,
  co2_reduction_tons_per_year: 340, social_impact_score: 9, project_duration_months: 18,
};
const EVALUATE = "/api/v1/evaluate";
const scored = (n: number) => jsonResponse({ total_score: 50 + n, risk_level: "Medium" });

/**
 * /evaluate answers point 1 at once, holds point 2 until released, and answers
 * the rest with `rest` (a score by default). Every request's init is kept.
 */
function serveSweep(rest: (n: number) => Response = scored) {
  const held = deferred<Response>();
  const inits: RequestInit[] = [];
  const stub = routeFetch(
    [
      ["POST", EVALUATE, ({ init }) => {
        inits.push(init);
        const n = inits.length;
        if (n === 1) return scored(n);
        if (n === 2) return held.promise;
        return rest(n);
      }],
      ["POST", "/api/v1/auth/login-json", () => jsonResponse({ access_token: "tok-b", refresh_token: "r", token_type: "bearer", expires_in: 1 })],
      ["GET", "/api/v1/auth/me", () => jsonResponse(SPECIALIST_B)],
    ],
    () => jsonResponse({}),
  );
  const sweepCalls = () => callsOf(stub).filter((c) => c.url === EVALUATE);
  return { held, inits, sweepCalls };
}

const sweepButton = () => screen.getByRole("button", { name: /Run sweep|Sweeping…/ });
const renderWhatIf = () => renderWithQuery(<WhatIf form={FORM} lastRun={{ ...FORM, total_score: 60 }} />);
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); });

beforeEach(() => {
  vi.restoreAllMocks();
  stubChartLayout();
  seedSession(SPECIALIST_A, "tok-a");
});

describe("a sweep must not continue after a possible unexpected write", () => {
  it.each(["body", "status"])("stops at a save signal in the %s", async signal => {
    const { held, sweepCalls } = serveSweep();
    const { container } = renderWhatIf();
    await userEvent.click(sweepButton());
    await waitFor(() => expect(sweepCalls()).toHaveLength(2));
    // The independently debounced sensitivity request can finish before
    // point two. Exercise both alerts deterministically, even on a fast run.
    const sensitivity = await screen.findByText("Sensitivity did not return a valid ESG baseline.");
    expect(sensitivity).toHaveAttribute("role", "alert");
    held.resolve(signal === "body" ? jsonResponse({ total_score: 83, saved: true }) : new Response(null, { status: 201 }));
    await settle();
    expect(sweepCalls()).toHaveLength(2);
    expect(screen.getByText("Sweep stopped. Unexpected save information. Check your history before trying again."))
      .toHaveAttribute("role", "alert");
    expect(sensitivity).toBeVisible();
    expect(screen.getAllByRole("alert")).toHaveLength(2);
    expect(sweepButton()).toBeEnabled();
    expect(container.querySelector(".recharts-line")).toBeNull();
  });
});

describe("a sweep stops when its session ends", () => {
  it("stops at a 401 and sends nothing without the Bearer (the session-expired notice is the boundary's)", async () => {
    const { held, sweepCalls } = serveSweep();
    renderWhatIf();
    await userEvent.click(sweepButton());
    await waitFor(() => expect(sweepCalls()).toHaveLength(2));

    held.resolve(new Response("expired", { status: 401 }));
    await settle();

    expect(sweepCalls()).toHaveLength(2);
    expect(sweepCalls().every((c) => c.headers["Authorization"] === "Bearer tok-a")).toBe(true);
    expect(useAuth.getState().user).toBeNull();
  });

  it("stops at a sign-out", async () => {
    const { held, sweepCalls } = serveSweep();
    renderWhatIf();
    await userEvent.click(sweepButton());
    await waitFor(() => expect(sweepCalls()).toHaveLength(2));

    await act(async () => { await useAuth.getState().logout(); });
    held.resolve(scored(2));
    await settle();

    expect(sweepCalls()).toHaveLength(2);
    expect(sweepCalls().some((c) => c.headers["Authorization"] === undefined)).toBe(false);
  });

  it("sends nothing under B's token after a switch, and draws none of A's points", async () => {
    const { held, sweepCalls } = serveSweep();
    const { container } = renderWhatIf();
    await userEvent.click(sweepButton());
    await waitFor(() => expect(sweepCalls()).toHaveLength(2));

    await act(async () => { await useAuth.getState().login("spec-b", "pw"); });
    expect(useAuth.getState().user).toEqual(SPECIALIST_B);
    held.resolve(scored(2));
    await settle();

    expect(sweepCalls().some((c) => c.headers["Authorization"] === "Bearer tok-b")).toBe(false);
    expect(sweepCalls()).toHaveLength(2);
    expect(container.querySelector(".recharts-responsive-container")).toBeNull();
  });
});

describe("a sweep stops when the role is refused", () => {
  it("stops at a 403, keeps the session, and says why", async () => {
    const { held, sweepCalls } = serveSweep();
    renderWhatIf();
    await userEvent.click(sweepButton());
    await waitFor(() => expect(sweepCalls()).toHaveLength(2));

    held.resolve(new Response("no", { status: 403 }));
    expect(await screen.findByText("Sweep stopped: not available for your role.")).toHaveAttribute("role", "alert");

    expect(sweepCalls()).toHaveLength(2);
    expect(sweepButton()).toHaveTextContent("Run sweep");
    expect(useAuth.getState().user).toEqual(SPECIALIST_A);
  });
});

describe("a sweep stops when its component goes", () => {
  it("aborts the request in flight and sends no more", async () => {
    const { held, inits, sweepCalls } = serveSweep();
    const { unmount } = renderWhatIf();
    await userEvent.click(sweepButton());
    await waitFor(() => expect(sweepCalls()).toHaveLength(2));

    unmount();
    expect(inits[1].signal?.aborted).toBe(true);
    held.resolve(scored(2));
    await settle();

    expect(sweepCalls()).toHaveLength(2);
  });
});

describe("switching the sweep parameter", () => {
  it("cancels the budget run and sends only CO2 points under the new selection", async () => {
    const { held, inits, sweepCalls } = serveSweep();
    const { container } = renderWhatIf();

    await userEvent.click(sweepButton());
    await waitFor(() => expect(sweepCalls()).toHaveLength(2));
    expect(sweepCalls()[0].body).toMatchObject({ budget_usd: 50000, co2_reduction_tons_per_year: 340 });

    const co2 = screen.getByRole("button", { name: "CO2 (t/yr)" });
    await userEvent.click(co2);
    expect(inits[1].signal?.aborted).toBe(true);
    expect(co2).toHaveAttribute("aria-pressed", "true");
    expect(sweepButton()).toHaveTextContent("Run sweep");
    expect(container.querySelector(".recharts-responsive-container")).toBeNull();

    await userEvent.click(sweepButton());
    await waitFor(() => expect(sweepButton()).toHaveTextContent("Run sweep"));
    expect(sweepCalls()).toHaveLength(14);
    const co2Calls = sweepCalls().slice(2);
    expect(co2Calls.every(call => (call.body as typeof FORM).budget_usd === FORM.budget_usd)).toBe(true);
    expect(co2Calls[0].body).toMatchObject({ co2_reduction_tons_per_year: 50 });
    expect(co2Calls[11].body).toMatchObject({ co2_reduction_tons_per_year: 800 });

    held.resolve(scored(2));
    await settle();
    expect(sweepCalls()).toHaveLength(14);
    expect(container.querySelector(".recharts-line")).toBeInTheDocument();
  });
});

describe("a sweep with no scores", () => {
  it("reports the missing data when every answer is an empty success", async () => {
    const stub = routeFetch([["POST", EVALUATE, () => jsonResponse({})]], () => jsonResponse({}));
    const { container } = renderWhatIf();

    await userEvent.click(sweepButton());
    await waitFor(() => expect(sweepButton()).toHaveTextContent("Run sweep"));

    expect(callsOf(stub).filter(call => call.url === EVALUATE)).toHaveLength(12);
    expect(container.querySelector(".recharts-responsive-container")).toBeNull();
    expect(screen.getByText("No valid scores were returned for this sweep.")).toHaveAttribute("role", "alert");
  });
});

describe("a sweep that is not interrupted", () => {
  it("still sends all twelve points with the Bearer and draws them", async () => {
    // Control: the guards must not stop a sweep that nothing interrupted.
    const { held, sweepCalls } = serveSweep();
    const { container } = renderWhatIf();
    await userEvent.click(sweepButton());
    await waitFor(() => expect(sweepCalls()).toHaveLength(2));
    held.resolve(scored(2));

    await waitFor(() => expect(sweepButton()).toHaveTextContent("Run sweep"));
    expect(sweepCalls()).toHaveLength(12);
    expect(sweepCalls().every((c) => c.headers["Authorization"] === "Bearer tok-a")).toBe(true);
    expect(container.querySelector(".recharts-responsive-container")).not.toBeNull();
  });

  it("loses only the failing point on a 503, and keeps going", async () => {
    const { held, sweepCalls } = serveSweep();
    renderWhatIf();
    await userEvent.click(sweepButton());
    await waitFor(() => expect(sweepCalls()).toHaveLength(2));
    held.resolve(new Response("busy", { status: 503 }));

    await waitFor(() => expect(sweepButton()).toHaveTextContent("Run sweep"));
    expect(sweepCalls()).toHaveLength(12);
    expect(useAuth.getState().user).toEqual(SPECIALIST_A);
  });
});

describe("a stalled sweep", () => {
  it.each(["headers", "body"])("stops at point five on stalled %s and accepts only a fresh run", async stage => {
    vi.useFakeTimers();
    const held = deferred<Response>();
    const json = deferred<unknown>();
    const inits: RequestInit[] = [];
    routeFetch([["POST", EVALUATE, ({ init }) => {
      const n = inits.push(init);
      if (n !== 5) return scored(n);
      if (stage === "headers") return held.promise;
      const response = scored(n);
      vi.spyOn(response, "json").mockReturnValue(json.promise);
      return response;
    }]], () => jsonResponse({}));
    const { container, unmount } = renderWhatIf();
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    try {
      act(() => sweepButton().click());
      await advance(9_999);
      expect(inits).toHaveLength(5);
      expect(inits[4].signal?.aborted).toBe(false);
      expect(sweepButton()).toBeDisabled();
      await advance(51);
      expect(inits[4].signal?.aborted).toBe(true);
      expect(screen.getByText(/Point 5 of 12 timed out/)).toHaveAttribute("role", "alert");
      expect(sweepButton()).toBeEnabled();
      expect(container.querySelector(".wi-sweep")).toBeNull();
      await advance(30_000);
      expect(inits).toHaveLength(5);
      act(() => sweepButton().click());
      await advance(50);
      expect(inits).toHaveLength(17);
      expect(inits[5].body).toEqual(inits[0].body);
      expect(screen.queryByText(/timed out/)).toBeNull();
      held.resolve(scored(5));
      json.resolve({ total_score: 55 });
      await advance(10_050);
      expect(inits).toHaveLength(17);
      expect(inits.every(init => init.cache === "no-store")).toBe(true);
      expect(Array.from(container.querySelectorAll(".wi-sweep td"), cell => cell.textContent))
        .toEqual(Array.from({ length: 12 }, (_, i) => String(56 + i)));
    } finally {
      unmount();
      held.resolve(scored(5));
      json.resolve({});
      vi.useRealTimers();
    }
  });
});

describe("a sweep during an outage", () => {
  it("sends no points offline or automatically on reconnect", async () => {
    const { held, sweepCalls } = serveSweep();
    const { unmount } = renderWhatIf();
    try {
      act(() => onlineManager.setOnline(false));
      await userEvent.click(sweepButton());
      expect(sweepCalls()).toHaveLength(0);
      expect(screen.getByText(/Offline.*Run sweep/)).toHaveAttribute("role", "alert");
      act(() => onlineManager.setOnline(true));
      await settle();
      expect(sweepCalls()).toHaveLength(0);
      await userEvent.click(sweepButton());
      held.resolve(scored(2));
      await waitFor(() => expect(sweepCalls()).toHaveLength(12));
      expect(screen.queryByText(/Offline.*Run sweep/)).toBeNull();
      act(() => onlineManager.setOnline(false));
      expect(screen.getByText("View 12 values")).toBeVisible();
      expect(screen.queryByText(/Offline.*Run sweep/)).toBeNull();
    } finally {
      unmount();
      held.resolve(scored(2));
      onlineManager.setOnline(true);
    }
  });

  it("aborts at disconnect even when reconnected before the old reply", async () => {
    const { held, inits, sweepCalls } = serveSweep();
    const { container, unmount } = renderWhatIf();
    try {
      await userEvent.click(sweepButton());
      await waitFor(() => expect(sweepCalls()).toHaveLength(2));
      act(() => onlineManager.setOnline(false));
      expect(inits[1].signal?.aborted).toBe(true);
      expect(sweepButton()).toBeEnabled();
      act(() => onlineManager.setOnline(true));
      held.resolve(scored(2));
      await settle();
      expect(sweepCalls()).toHaveLength(2);
      expect(screen.getByText(/Offline.*Run sweep/)).toHaveAttribute("role", "alert");
      expect(container.querySelector(".wi-sweep")).toBeNull();
      await userEvent.click(sweepButton());
      await waitFor(() => expect(sweepCalls()).toHaveLength(14));
      expect(screen.getByText("View 12 values")).toBeVisible();
    } finally {
      unmount();
      held.resolve(scored(2));
      onlineManager.setOnline(true);
    }
  });
});

describe("a rate-limited sweep", () => {
  it.each(["3", "invalid", null])("stops at the first 429 and never resumes automatically (Retry-After %s)", async delay => {
    vi.useFakeTimers();
    let attempts = 0;
    routeFetch([["POST", EVALUATE, () => {
      if (++attempts !== 3) return scored(attempts);
      return new Response("limited", { status: 429, headers: delay ? { "Retry-After": delay } : {} });
    }]], () => jsonResponse({}));
    const { container, unmount } = renderWhatIf();
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    try {
      act(() => sweepButton().click());
      await advance(50);
      expect(attempts).toBe(3);
      expect(screen.getByText(/Request limit reached/)).toHaveAttribute("role", "alert");
      expect(container.querySelector(".wi-sweep")).toBeNull();
      if (delay === "3") {
        expect(sweepButton()).toBeDisabled();
        act(() => screen.getByRole("button", { name: "Social (1-10)" }).click());
        await advance(2_900);
        expect(sweepButton()).toBeDisabled();
        expect(screen.getByText(/Request limit reached/)).toHaveTextContent("3 seconds");
      } else {
        expect(sweepButton()).toBeEnabled();
      }
      await advance(30_000);
      expect(attempts).toBe(3);
      expect(sweepButton()).toBeEnabled();
      act(() => sweepButton().click());
      await advance(50);
      expect(attempts).toBe(15);
      expect(screen.getByText("View 12 values")).toBeInTheDocument();
      expect(screen.queryByText(/Request limit reached/)).toBeNull();
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });
});
