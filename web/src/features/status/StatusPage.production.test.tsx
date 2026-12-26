/**
 * The public status page against an unhealthy backend (#236).
 *
 * `status_summary()` has no `except`, so a database error propagates to a 500.
 * The page fetched with `.then(r => r.json())` -- no `r.ok` check -- so the
 * 500's error body (`{detail: ...}`) became the state, passed the `!d` guard,
 * and crashed on `d.components.map`. A status page that white-screens exactly
 * when the backend is down is the failure this guards against.
 *
 * A guarded component and a crashed one both leave an empty container, so the
 * DOM cannot tell them apart -- the thrown TypeError is the only observable
 * difference, so that is what is asserted (as in MapPage.production.test).
 */
import { onlineManager } from "@tanstack/react-query";
import { act, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import StatusPage from "./StatusPage";
import { deferred, renderWithQuery, routeFetch } from "@/test/utils";
import { stubJson, stubStatus } from "@/test/http";

const ALL_UP = JSON.stringify({
  overall: "operational",
  components: [
    { component: "api", ok: true },
    { component: "models", ok: true },
    { component: "database", ok: true },
    { component: "external_data", ok: true },
  ],
});

/** Answers each fetch in turn; the last answer repeats for any later call. */
function stubAnswers(...answers: Array<{ status: number; body: string }>) {
  let call = 0;
  const stub = vi.fn(async () => {
    const answer = answers[Math.min(call, answers.length - 1)];
    call += 1;
    return new Response(answer.body, {
      status: answer.status,
      headers: { "content-type": "application/json" },
    });
  });
  globalThis.fetch = stub as unknown as typeof fetch;
  return stub;
}

/** Lets a resolved fetch reach the screen; TanStack notifies on a timer. */
async function settle() {
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
}

/** Fires the page's own 30-second refresh timer, then lets it land. */
async function tickRefresh() {
  await act(async () => {
    vi.advanceTimersByTime(30_000);
  });
  await settle();
}

function captureTypeErrors(): string[] {
  const thrown: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...args) => {
    thrown.push(args.map(String).join(" "));
  });
  return thrown;
}

describe("StatusPage survives an unhealthy backend", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => onlineManager.setOnline(true));

  it.each([206, 200])("rejects a partial response with all four green checks (HTTP %i)", async status => {
    routeFetch([["GET", "/api/v1/status/uptime", () => {
      const r = new Response(ALL_UP, { status });
      if (status === 200) r.headers.set("Content-Range", "bytes 0-99/300");
      return r;
    }]]);
    const { queryByText, findByText } = renderWithQuery(<StatusPage />);
    expect(await findByText("Status temporarily unavailable")).toBeTruthy();
    expect(queryByText("All four core checks passed")).toBeNull();
  });

  it("removes all green checks when offline until the reconnect request succeeds", async () => {
    const fresh = deferred<Response>();
    let checks = 0;
    routeFetch([["GET", "/api/v1/status/uptime", () =>
      ++checks === 1 ? new Response(ALL_UP) : fresh.promise]]);
    const { findByText, queryByText, queryAllByText } = renderWithQuery(<StatusPage />);
    await findByText("All four core checks passed");
    act(() => onlineManager.setOnline(false));
    await findByText(/You are offline/);
    expect(queryByText("All four core checks passed")).toBeNull();
    expect(queryAllByText("Passed")).toHaveLength(0);
    expect(checks).toBe(1);
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(checks).toBe(2));
    expect(queryByText("All four core checks passed")).toBeNull();
    fresh.resolve(new Response(ALL_UP));
    await findByText("All four core checks passed");
    expect(checks).toBe(2);
  });

  it("does not crash when /status/uptime answers 500 (its error body is not a status)", async () => {
    stubStatus(500, JSON.stringify({ detail: "database is down" }));
    const thrown = captureTypeErrors();

    renderWithQuery(<StatusPage />);
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(thrown.filter((m) => /TypeError/.test(m))).toEqual([]);
  });

  it("does not crash on a 200 that carries no components", async () => {
    stubJson({});
    const thrown = captureTypeErrors();

    renderWithQuery(<StatusPage />);
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(thrown.filter((m) => /TypeError/.test(m))).toEqual([]);
  });

  it("renders the components on a well-formed 200", async () => {
    stubJson({
      overall: "operational",
      components: [
        { component: "api", ok: true },
        { component: "database", ok: false },
      ],
    });

    const { findByText } = renderWithQuery(<StatusPage />);

    expect(await findByText("API")).toBeTruthy();
    expect(await findByText("Database")).toBeTruthy();
  });

  it("shows no uptime columns when response has only component and ok", async () => {
    stubJson({
      overall: "operational",
      components: [
        { component: "api", ok: true },
        { component: "database", ok: true },
      ],
    });

    const { container, findByText } = renderWithQuery(<StatusPage />);

    // Wait for the page to render
    expect(await findByText("API")).toBeTruthy();
    expect(await findByText("Database")).toBeTruthy();

    // The word "uptime" should not appear anywhere in the rendered page
    const text = container.textContent || "";
    expect(text.toLowerCase()).not.toMatch(/uptime/);
  });
});

describe("StatusPage does not keep saying operational after a failed refresh (F053)", () => {
  beforeEach(() => {
    // Only the interval is faked: it is the page's own 30-second refresh timer.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("drops the green headline when the 30-second refresh fails", async () => {
    const fetchMock = stubAnswers(
      { status: 200, body: ALL_UP },
      { status: 500, body: JSON.stringify({ detail: "database is down" }) },
    );
    const { getByText, queryByText, container } = renderWithQuery(<StatusPage />);
    await settle();
    expect(getByText("All four core checks passed")).toBeTruthy();

    await tickRefresh();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(queryByText("All four core checks passed")).toBeNull();
    expect(getByText("Current status unknown")).toBeTruthy();
    expect(container.textContent).toMatch(/Last response received/);
    expect(container.querySelectorAll("tbody td")).toHaveLength(4);
    expect(Array.from(container.querySelectorAll("tbody td")).every(td => td.textContent?.includes("Previously passed"))).toBe(true);
    // The last successful rows stay on the page, labelled, rather than vanishing.
    expect(getByText("API")).toBeTruthy();
  });

  it("returns to operational once a later refresh succeeds", async () => {
    stubAnswers(
      { status: 200, body: ALL_UP },
      { status: 500, body: "database is down" },
      { status: 200, body: ALL_UP },
    );
    const { getByText, queryByText } = renderWithQuery(<StatusPage />);
    await settle();

    await tickRefresh();
    expect(getByText("Current status unknown")).toBeTruthy();

    await tickRefresh();
    expect(getByText("All four core checks passed")).toBeTruthy();
    expect(queryByText("Current status unknown")).toBeNull();
  });

  it("stays neutral when the very first answer is a failure", async () => {
    stubAnswers({ status: 500, body: "database is down" });
    const { getByText, queryByText } = renderWithQuery(<StatusPage />);
    await settle();

    expect(getByText("Status temporarily unavailable")).toBeTruthy();
    expect(queryByText("All four core checks passed")).toBeNull();
  });
});

describe("StatusPage reads components[].ok as a boolean only (F054)", () => {
  it("shows a component with no ok field as Unknown, not as Failed", async () => {
    stubJson({
      overall: "operational",
      components: [
        { component: "api", ok: true },
        { component: "database" },
      ],
    });

    const { findByText, getByText, queryByText } = renderWithQuery(<StatusPage />);

    expect(await findByText("Database")).toBeTruthy();
    expect(getByText("Unknown")).toBeTruthy();
    expect(queryByText("Failed")).toBeNull();
    expect(queryByText("All four core checks passed")).toBeNull();
    expect(getByText("Status incomplete")).toBeTruthy();
  });

  it("treats a non-boolean ok (0 or the string false) as Unknown, not as a measured Down", async () => {
    stubJson({
      overall: "operational",
      components: [
        { component: "api", ok: true },
        { component: "models", ok: 0 },
        { component: "database", ok: "false" },
        { component: "external_data", ok: true },
      ],
    });

    const { findByText, getAllByText, queryByText } = renderWithQuery(<StatusPage />);

    expect(await findByText("ML Models")).toBeTruthy();
    expect(getAllByText("Unknown")).toHaveLength(2);
    expect(queryByText("Failed")).toBeNull();
  });

  it("explains probe scope and identifies the local receipt time", async () => {
    stubJson(JSON.parse(ALL_UP));
    const { findByRole, getByRole, container } = renderWithQuery(<StatusPage />);
    const table = await findByRole("table", { name: "Latest service checks" });
    expect(table).toHaveTextContent(/RandomForest/);
    expect(table).toHaveTextContent(/at least 20 countries/i);
    expect(table).toHaveTextContent(/freshness is not checked/i);
    expect(getByRole("status")).toHaveTextContent("All four core checks passed");
    expect(container.querySelector("time")?.getAttribute("datetime")).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(container).toHaveTextContent("Response received");
  });

  it("does not claim a provider outage when the country count check fails", async () => {
    const data = JSON.parse(ALL_UP);
    data.components[3].ok = false;
    stubJson(data);
    const { findByText } = renderWithQuery(<StatusPage />);
    const row = (await findByText("External Data")).closest("tr");
    expect(row).toHaveTextContent("Failed");
    expect(row).not.toHaveTextContent("Down");
  });

  it("still renders a real false as Failed, and the page as degraded", async () => {
    stubJson({
      overall: "degraded",
      components: [
        { component: "api", ok: true },
        { component: "database", ok: false },
      ],
    });

    const { findByText, getByText, queryByText } = renderWithQuery(<StatusPage />);

    expect(await findByText("Failed")).toBeTruthy();
    expect(getByText("Some checks failed")).toBeTruthy();
    expect(queryByText("Unknown")).toBeNull();
  });

  it.each([
    ["api"],
    ["api", "database", "models", "models"],
    ["api", "database", "models", "__proto__"],
    ["api", "database", "models", "external_data", "api"],
  ].map(names => ({ names })))("does not give a green headline for $names", async ({ names }) => {
    stubJson({ overall: "operational", components: names.map(component => ({ component, ok: true })) });
    const { findByText, queryByText } = renderWithQuery(<StatusPage />);
    expect(await findByText("Status incomplete")).toBeTruthy();
    expect(queryByText("All four core checks passed")).toBeNull();
  });

  it("still renders real true values as Passed under the all-clear headline", async () => {
    stubJson(JSON.parse(ALL_UP));

    const { findAllByText, getByText, queryByText } = renderWithQuery(<StatusPage />);

    expect(await findAllByText("Passed")).toHaveLength(4);
    expect(queryByText("All systems operational")).toBeNull();
    expect(getByText(/Drift monitoring and the model registry/)).toBeTruthy();
    expect(getByText("All four core checks passed")).toBeTruthy();
    expect(queryByText("Unknown")).toBeNull();
  });
});

describe("deadline on a live status refresh", () => {
  afterEach(() => vi.useRealTimers());

  it.each(["headers", "body"])("drops stale green during stalled %s and accepts the next poll", async stage => {
    vi.useFakeTimers();
    const late = deferred<Response>();
    const json = deferred<unknown>();
    let pendingSignal: AbortSignal | undefined;
    let count = 0;
    routeFetch([["GET", "/api/v1/status/uptime", ({ init }) => {
      if (++count !== 2) return new Response(ALL_UP);
      pendingSignal = init.signal ?? undefined;
      if (stage === "headers") return late.promise;
      const response = new Response(ALL_UP);
      vi.spyOn(response, "json").mockReturnValue(json.promise);
      return response;
    }]]);
    const { getByText, queryByText } = renderWithQuery(<StatusPage />);
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await advance(50);
    expect(getByText("All four core checks passed")).toBeTruthy();
    await advance(30_000);
    expect(count).toBe(2);
    expect(pendingSignal?.aborted).toBe(false);
    await advance(10_000);
    expect(pendingSignal?.aborted).toBe(true);
    expect(queryByText("All four core checks passed")).toBeNull();
    expect(getByText("Current status unknown")).toBeTruthy();
    late.resolve(new Response(ALL_UP));
    json.resolve(JSON.parse(ALL_UP));
    await advance(50);
    expect(getByText("Current status unknown")).toBeTruthy();
    expect(count).toBe(2);
    await advance(30_000);
    expect(count).toBe(3);
    expect(getByText("All four core checks passed")).toBeTruthy();
  });
});
