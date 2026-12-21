/**
 * The history page when the request fails, and when the history is empty.
 *
 * "Absent" and "empty" are different answers (#236), and this page gave the
 * same one to both. `/history` answers 200 with `items` and `total` every time
 * (app/api/evaluate.py, `get_history`); when the request fails there is no
 * answer at all. The header read `query.data?.total ?? 0` and averaged an empty
 * list to `0`, and the empty state was gated only on "not loading" -- so a
 * failed request printed "Failed to load", then "0 evaluations · avg score
 * 0.0", then "No evaluations match the current filters." Three claims, and the
 * first was the only true one.
 *
 * The average had the same problem on a real, empty answer: the mean of no
 * rows is not 0.0, it is nothing.
 *
 * Measured with transport stubs, not deduced.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, waitFor, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import userEvent from "@testing-library/user-event";
import { onlineManager } from "@tanstack/react-query";

vi.mock("@/api/mock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/mock")>();
  return { ...actual, isMock: false };
});

import HistoryPage from "./HistoryPage";
import { isMock } from "@/api/mock";
import { ADMIN, ANALYST, SPECIALIST_A, deferred, renderWithQuery, seedSession } from "@/test/utils";
import { callsOf, stubJson, stubStatus } from "@/test/http";
import { historyApi } from "@/api/endpoints/history";
import { session, SessionChangedError } from "@/lib/session";

const renderPage = () => renderWithQuery(<MemoryRouter><HistoryPage /></MemoryRouter>);

const LocationProbe = () => {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}{location.search}</output>;
};

/** The header line: "N evaluations · page average score X · page P of Q". */
const header = (c: HTMLElement) => c.querySelector(".ev-meta")?.textContent ?? "";

const row = (id: number, total_score: number | null) => ({
  id, created_at: "2026-09-20T10:00:00Z", region: "Europe", total_score,
  // A percentage, as `/history` returns it -- the same scale as `/evaluate`
  // (tests/test_history_probability_scale.py pins that on the backend). This
  // fixture was a fraction, `total_score / 100 + 0.05`, which the API never
  // sends -- and on a fraction the page's `* 100` looked right.
  success_probability: total_score == null ? null : Math.min(100, total_score + 5),
  risk_level: "LOW", budget: 150000, duration_months: 18,
});

describe("the guard on these tests", () => {
  it("really is in production mode", () => {
    expect(isMock).toBe(false);
  });
});

describe("HistoryPage when the request fails", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    stubStatus(503);
  });

  it("does not report zero evaluations it never counted", async () => {
    const { container } = renderPage();
    // Wait for the answer, not for the label: the header renders before the
    // query settles, and reading it early reads the fallback.
    await waitFor(() => expect(container.textContent).toContain("Failed to load"));
    expect(header(container)).not.toMatch(/\b0 evaluations/);
  });

  it("does not print an average score of nothing", async () => {
    const { container } = renderPage();
    await waitFor(() => expect(container.textContent).toContain("Failed to load"));
    expect(header(container)).not.toContain("page average score 0.0");
  });

  it("does not say that no evaluations match the filters", async () => {
    const { container } = renderPage();
    await waitFor(() => expect(container.textContent).toContain("Failed to load"));
    expect(container.textContent).not.toContain("No evaluations match the current filters.");
  });

  it.each(["headers", "body"])("bounds stalled history %s and recovers the same filter once", async stage => {
    vi.useFakeTimers();
    const headers = deferred<Response>();
    const json = deferred<unknown>();
    const empty = { items: [], total: 0, limit: 20, offset: 0 };
    const stub = stubJson({ items: [row(3, 73)], total: 1, limit: 20, offset: 0 });
    stub.mockResolvedValueOnce(Response.json(empty));
    const stuck = Response.json(empty);
    vi.spyOn(stuck, "json").mockReturnValue(json.promise);
    stub.mockImplementationOnce(() => stage === "headers" ? headers.promise : Promise.resolve(stuck));
    const { container, unmount } = renderPage();
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    try {
      await advance(50);
      expect(screen.getByText(/No evaluations match/)).toBeVisible();
      const region = screen.getByRole("textbox", { name: "Filter by region" });
      fireEvent.change(region, { target: { value: "Europe" } });
      await advance(9_999);
      expect(container.querySelector(".hist-skel")).toBeInTheDocument();
      await advance(51);
      expect(container.querySelector(".hist-skel")).toBeNull();
      expect(screen.getByRole("alert")).toHaveTextContent(/History timed out/);
      expect(header(container)).not.toContain("0 evaluations");
      expect(screen.queryByText(/No evaluations match/)).toBeNull();
      await advance(20_000);
      expect(stub).toHaveBeenCalledTimes(2);
      fireEvent.click(screen.getByRole("button", { name: "Retry history" }));
      await advance(50);
      expect(screen.getByText("Evaluation #3")).toBeVisible();
      headers.resolve(Response.json(empty));
      json.resolve(empty);
      await advance(50);
      expect(screen.getByText("Evaluation #3")).toBeVisible();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(region).toHaveValue("Europe");
      const calls = callsOf(stub);
      expect(calls.map(c => c.method)).toEqual(["GET", "GET", "GET"]);
      expect(calls[2].url).toBe(calls[1].url);
      expect(calls[2].url).toContain("region=Europe");
    } finally {
      unmount();
      headers.resolve(Response.json(empty));
      json.resolve(empty);
      vi.useRealTimers();
    }
  });

  it.each(["503", "network"])("retries %s once with the region filter and never posts", async failure => {
    const stub = stubJson({ items: [row(3, 73)], total: 1, limit: 20, offset: 0 });
    stub.mockResolvedValueOnce(Response.json({ items: [], total: 0, limit: 20, offset: 0 }));
    if (failure === "503") stub.mockResolvedValueOnce(new Response("private diagnostic", { status: 503 }));
    else stub.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    renderPage();
    await screen.findByText("No evaluations match the current filters.");
    const region = screen.getByRole("textbox", { name: "Filter by region" });
    fireEvent.change(region, { target: { value: "Europe" } });
    expect(await screen.findByRole("alert")).toHaveTextContent("Failed to load");
    expect(screen.queryByText(/No evaluations match/)).toBeNull();
    expect(screen.queryByText(/private diagnostic/)).toBeNull();
    expect(stub).toHaveBeenCalledTimes(2);
    await userEvent.click(screen.getByRole("button", { name: "Retry history" }));

    expect(await screen.findByText("Evaluation #3")).toBeVisible();
    expect(region).toHaveValue("Europe");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(callsOf(stub).map(call => call.method)).toEqual(["GET", "GET", "GET"]);
    const [, initial, retry] = callsOf(stub);
    expect(new URL(initial.url, "http://localhost").searchParams.get("region")).toBe("Europe");
    expect(retry.url).toBe(initial.url);
  });

  it.each([403, 422])("does not offer Retry history for HTTP %i", async status => {
    const requests = stubStatus(status);
    renderPage();
    await screen.findByRole("alert");
    expect(screen.queryByRole("button", { name: "Retry history" })).not.toBeInTheDocument();
    await act(async () => { onlineManager.setOnline(false); });
    await act(async () => { onlineManager.setOnline(true); });
    expect(requests).toHaveBeenCalledOnce();
  });
});

describe("HistoryPage when its first GET is paused offline", () => {
  it("keeps the filtered request pending and sends it once after reconnect", async () => {
    const stub = stubJson({ items: [row(3, 73)], total: 1, limit: 20, offset: 0 });
    try {
      await act(async () => { onlineManager.setOnline(false); });
      const { container } = renderPage();
      const region = screen.getByRole("textbox", { name: "Filter by region" });
      fireEvent.change(region, { target: { value: "Europe" } });

      expect(screen.getByRole("status")).toHaveTextContent("Offline");
      expect(region).toHaveValue("Europe");
      expect(stub).not.toHaveBeenCalled();
      expect(container.querySelector(".cr-empty, .hist-skel, .hist-item")).toBeNull();
      expect(screen.getByRole("button", { name: /Export CSV/ })).toBeDisabled();
      expect(screen.queryByRole("button", { name: "Retry history" })).toBeNull();

      await act(async () => { onlineManager.setOnline(true); });
      expect(await screen.findByText("Evaluation #3")).toBeVisible();
      expect(region).toHaveValue("Europe");
      expect(callsOf(stub).map(call => call.method)).toEqual(["GET"]);
      expect(new URL(callsOf(stub)[0].url, "http://localhost").searchParams.get("region")).toBe("Europe");

      expect(screen.getByRole("button", { name: /Export CSV/ })).toBeEnabled();
      expect(screen.queryByText(/Offline/)).toBeNull();
    } finally {
      await act(async () => { onlineManager.setOnline(true); });
    }
  });
});

describe("history requires a completed reply", () => {
  it.each(["list", "detail"])("discards the %s JSON if the account changed during parsing", async kind => {
    const body = deferred<unknown>();
    const pending = new Response(null);
    const read = vi.spyOn(pending, "json").mockReturnValue(body.promise);
    globalThis.fetch = vi.fn(async () => pending);
    const request = kind === "list" ? historyApi.list() : historyApi.getById(3);
    const check = expect(request).rejects.toBeInstanceOf(SessionChangedError);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    session.advance();
    body.resolve(kind === "list" ? { items: [row(3, 73)], total: 1 } : row(3, 73));
    await check;
  });

  it.each([200, 503])("keeps a diagnostic in HTTP %i out of the history screen", async status => {
    stubStatus(status, "private diagnostic");
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelector(".hist-skel")).toBeNull());
    expect(screen.getByRole("alert")).toHaveTextContent(/Failed to load/);
    expect(screen.getByRole("alert")).not.toHaveTextContent("private diagnostic");
    expect(container.querySelector(".cr-empty")).toBeNull();
  });


  it.each([202, 206, 204, 200])("keeps unavailable rows and totals hidden until a complete retry (%i)", async status => {
    const data = { total: 1, items: [row(3, 73)], limit: 20, offset: 0 };
    const stub = stubJson(data);
    stub.mockResolvedValueOnce(new Response(status === 204 ? null : JSON.stringify(data), {
      status, headers: status === 200 ? { "Content-Range": "bytes 0-127/900" } : {},
    }));
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelector(".hist-skel")).toBeNull());
    expect(container.querySelector(".hist-item")).toBeNull();
    expect(header(container)).toContain("— evaluations");
    expect(header(container)).toContain("page average score —");
    expect(container.querySelector(".cr-empty")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent(/incomplete/i);
    expect(stub).toHaveBeenCalledOnce();

    await userEvent.click(screen.getByRole("button", { name: "Retry history" }));
    expect(await screen.findByText("Evaluation #3")).toBeVisible();
    expect(header(container)).toContain("page average score 73.0");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(stub).toHaveBeenCalledTimes(2);
  });
});

describe("HistoryPage when the history is genuinely empty", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    stubJson({ items: [], total: 0, limit: 20, offset: 0 });
  });

  it("still says zero, because the server counted zero", async () => {
    // Control. A fix that dashes every number would pass the tests above and
    // hide a true "0 evaluations" -- which is exactly what an operator needs
    // to see on a fresh deployment.
    const { container } = renderPage();
    // Wait on the empty-state line, which appears only once the answer is in.
    // Waiting on "0 evaluations" would be satisfied by the very fallback this
    // file is about -- it is on screen before the request settles -- and was:
    // the first version of this control read the loading skeleton and failed.
    await waitFor(() => expect(container.textContent).toContain("No evaluations match the current filters."));
    expect(header(container)).toMatch(/\b0 evaluations/);
  });

  it("does not average an empty list to 0.0", async () => {
    const { container } = renderPage();
    await waitFor(() => expect(container.textContent).toContain("No evaluations match the current filters."));
    expect(header(container)).not.toContain("page average score 0.0");
    expect(header(container)).toContain("page average score —");
  });
});

describe("HistoryPage with real rows", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  const firstPage = {
    total: 57, limit: 20, offset: 0,
    items: [row(1, 70), row(2, 81), ...Array.from({ length: 18 }, (_, i) => row(i + 3, null))],
  };

  it.each([
    { total: -1 }, { total: "1" }, { total: 1.5 }, { total: Number.MAX_SAFE_INTEGER + 1 },
    { total: 0 }, { total: 2 }, { total: 21, items: [] }, { limit: 10 },
    { offset: 20 }, { offset: undefined }, { limit: undefined },
    { total: 21, items: Array.from({ length: 21 }, (_, i) => row(i + 1, 90)) },
  ])("rejects inconsistent pagination before displaying the count (case %#)", async patch => {
    stubJson({ items: [row(3, 73)], total: 1, offset: 0, limit: 20, ...patch });
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelector(".hist-skel")).toBeNull());
    expect(header(container)).toContain("— evaluations");
    expect(header(container)).toContain("page average score —");
    expect(container.querySelector(".hist-item")).toBeNull();
    expect(container.querySelector(".cr-empty")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent(/incomplete/i);
  });

  it.each(["%", "_", "\\", "th_a", "a/B", "nOrTh"])(
    "requires the literal region fragment %s before reporting totals or scores", async region => {
      const match = { ...row(1, 60), region: "North_A/B%\\West" };
      const valid = { items: [match], total: 1, limit: 20, offset: 0 };
      const stub = stubJson(valid);
      stub.mockResolvedValueOnce(Response.json(valid))
        .mockResolvedValueOnce(Response.json({ ...valid, items: [match, row(2, 80)], total: 2 }));
      const { container } = renderPage();
      await screen.findByText("Evaluation #1");
      fireEvent.change(screen.getByLabelText("Filter by region"), { target: { value: region } });
      await waitFor(() => expect(container.querySelector(".hist-skel")).toBeNull());
      expect(container.querySelector(".hist-item")).toBeNull();
      expect(header(container)).toContain("page average score —");
      expect(screen.getByRole("alert")).toHaveTextContent("Some evaluations do not match the selected filters");
      fireEvent.click(screen.getByRole("button", { name: "Retry history" }));
      expect(await screen.findByText("Evaluation #1")).toBeVisible();
      expect(header(container)).toContain("page average score 60.0");
      expect(callsOf(stub).slice(1).map(call => new URL(call.url, "http://localhost").searchParams.get("region")))
        .toEqual([region, region]);
    },
  );

  it("rejects inconsistent pagination on Next and retries the same last page", async () => {
    const first = { ...firstPage, total: 21 };
    const stub = stubJson({ items: [row(21, 64)], total: 21, limit: 20, offset: 20 });
    stub.mockResolvedValueOnce(Response.json(first)).mockResolvedValueOnce(Response.json(first));
    const { container } = renderPage();
    await screen.findByText("Evaluation #1");
    await userEvent.click(screen.getByRole("button", { name: /Next/ }));
    await waitFor(() => expect(container.querySelector(".hist-skel")).toBeNull());
    expect(container.querySelector(".hist-item")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Retry history" }));
    expect(await screen.findByText("Evaluation #21")).toBeVisible();
    expect(header(container)).toContain("page 2 of 2");
    expect(header(container)).toContain("page average score 64.0");
    expect(screen.getByRole("button", { name: /Next/ })).toBeDisabled();
    expect(stub).toHaveBeenCalledTimes(3);
  });

  it.each([
    { name: { text: "hidden" } }, { risk_level: [] }, { created_at: 12 }, { region: ["Europe"] },
    { budget: "100000" }, { duration_months: 1.5 }, { variant_of_evaluation_id: {} },
  ])("rejects malformed rows %j without averaging a partial list", async patch => {
    const page = { items: [row(3, 73), row(4, 25)], total: 2, limit: 20, offset: 0 };
    const stub = stubJson(page);
    stub.mockResolvedValueOnce(Response.json({ ...page, items: [row(3, 73), { ...row(4, 25), ...patch }] }));
    const { container } = renderPage();
    expect(await screen.findByRole("alert")).toHaveTextContent(/incomplete|unreadable/i);
    expect(container.querySelector(".hist-item")).toBeNull();
    expect(header(container)).toContain("page average score —");
    expect(screen.queryByText(/No evaluations match/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Retry history" }));
    expect(await screen.findByText("Evaluation #4")).toBeVisible();
    expect(header(container)).toContain("page average score 49.0");
    expect(stub).toHaveBeenCalledTimes(2);
  });

  it("preserves fractional dollars in the budget on each history row", async () => {
    stubJson({ items: [{ ...row(1, 73), budget: 12345.6789 }], total: 1, limit: 20, offset: 0 });
    renderPage();
    await screen.findByText("Evaluation #1");
    expect(screen.getByText("$12,345.6789")).toBeVisible();
  });

  it("preserves valid rows and excludes each invalid ESG score from the average", async () => {
    const items = [0, 100, -0.01, 100.001, "70", null, 65].map((total_score, i) => ({
      ...row(i + 1, 65), total_score,
    }));
    stubJson({ items, total: items.length, limit: 20, offset: 0 });
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelectorAll(".hist-item")).toHaveLength(items.length));
    const cells = Array.from(container.querySelectorAll(".hist-item"), item => item.children[2].textContent);
    expect(cells).toEqual(["0.0", "100.0", "Invalid score", "Invalid score", "Invalid score", "—", "65.0"]);
    expect(header(container)).toContain("page average score 55.0");
  });

  it("shows the count and the average the server's rows give", async () => {
    // Control: the true values are still on screen.
    stubJson(firstPage);
    const { container } = renderPage();
    await waitFor(() => expect(header(container)).toMatch(/\b57 evaluations/));
    expect(header(container)).toContain("page average score 75.5");
  });

  // F055: `/history` sends the count for the whole filter and only one page of
  // rows, so a mean taken here covers the rows on screen. The label must say so;
  // beside "57 evaluations" an unqualified "avg score" reads as the mean of all 57.
  it("labels the average as the page's, not the filter's", async () => {
    stubJson(firstPage);
    const { container } = renderPage();
    await waitFor(() => expect(header(container)).toMatch(/\b57 evaluations/));
    expect(header(container)).toContain("page average");
    expect(header(container)).not.toContain("avg score");
  });

  it("averages only the rows that carry a score", async () => {
    // `evaluations.total_score` is a nullable column. Whether production holds
    // such a row could not be determined from the repository, so the page is
    // made true either way: `a + null` used to count the row as a zero, and
    // `null.toFixed` in the row took the page down.
    stubJson({ items: [row(1, 70), row(2, null), row(3, 80)], total: 3, limit: 20, offset: 0 });
    const { container } = renderPage();
    await waitFor(() => expect(header(container)).toMatch(/\b3 evaluations/));
    expect(header(container)).toContain("page average score 75.0");
    const cells = Array.from(container.querySelectorAll(".hist-item")).map((b) => b.textContent ?? "");
    expect(cells).toHaveLength(3);
    expect(cells[1]).toContain("—");
    expect(cells[1]).not.toContain("0%");
  });
});

describe("the success probability column", () => {
  it("does not describe every row as a model prediction", async () => {
    stubJson({ items: [row(3, 60)], total: 1, limit: 20, offset: 0 });
    renderPage();
    expect(await screen.findByText("65%")).toBeVisible();
    expect(screen.getByText("Prob · unvalidated")).toHaveAttribute("title", expect.stringContaining("saved evaluation"));
  });

  it("shows the percentage the API returns, not a hundred times it", async () => {
    // 27.5 is what /evaluate and /history return for a project the model rates
    // at 27.5 %. The page multiplied it by 100 and printed "2750%".
    stubJson({ items: [{ ...row(1, 49.06), success_probability: 27.5 }], total: 1, limit: 20, offset: 0 });
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelector(".hist-item")).not.toBeNull());
    const cell = container.querySelector(".hist-estimate");
    expect(cell?.textContent).toBe("27.5%");
    expect(cell).toHaveAttribute("data-label", "Success probability · unvalidated");
  });

  it("distinguishes stored scores on opposite sides of the macro risk threshold", async () => {
    const items = [{ ...row(1, 69.99), risk_level: "Medium" }, { ...row(2, 70), risk_level: "Low" }];
    stubJson({ items, total: 2, limit: 20, offset: 0 });
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelectorAll(".hist-item")).toHaveLength(2));
    expect(Array.from(container.querySelectorAll('[data-label="ESG score"]'), c => c.textContent)).toEqual(["69.99", "70.0"]);
  });

  it("keeps estimates near the boundaries distinct from zero and certainty", async () => {
    const items = [0, 0.25, 99.95, 100].map((success_probability, i) => ({ ...row(i+1, 49.06), success_probability }));
    stubJson({ items, total: items.length, limit: 20, offset: 0 });
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelectorAll(".hist-estimate")).toHaveLength(4));
    const cells = Array.from(container.querySelectorAll(".hist-estimate"), c => c.textContent);
    expect(cells).toEqual(["0%", "0.25%", "99.95%", "100%"]);
  });
});

describe("Authentication (GHSA-jmpv-7wjf-87q9)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("shows a sign-in message when the server answers 401", async () => {
    stubStatus(401);
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelector(".hist-error")).not.toBeNull());
    const errorDiv = container.querySelector(".hist-error");
    expect(errorDiv?.textContent).toContain("Sign in to view evaluation history");
    expect(errorDiv?.textContent).not.toContain("Failed to load");
  });

  it("shows evaluation rows when the server answers 200", async () => {
    stubJson({ items: [row(1, 70)], total: 1, limit: 20, offset: 0 });
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelector(".hist-item")).not.toBeNull());
    expect(container.textContent).not.toContain("Sign in");
  });

  it("sends the Authorization header when exporting CSV", async () => {
    // Set a token
    const { auth } = await import("@/api/client");
    auth.set("test-token-abc123");

    const stub = stubJson({ items: [], total: 0, limit: 20, offset: 0 });
    renderPage();
    await waitFor(() => screen.findByText(/Export CSV/i));

    const user = userEvent.setup();
    await user.click(screen.getByText(/Export CSV/i));

    // Check that fetch was called with the Authorization header
    const { callsOf } = await import("@/test/http");
    const calls = callsOf(stub);
    const exportCall = calls.find((c) => c.url.includes("/api/v1/export/csv"));
    expect(exportCall).toBeDefined();
    expect(exportCall?.headers?.["Authorization"]).toBe("Bearer test-token-abc123");

    // Clean up
    auth.set(null);
  });
});

describe("History is the account's own, and says so", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("sends the Bearer and keeps the answer out of the HTTP cache", async () => {
    seedSession(SPECIALIST_A, "tok-a");
    const stub = stubJson({ items: [row(1, 70)], total: 1, limit: 20, offset: 0 });
    renderPage();
    await waitFor(() => expect(stub).toHaveBeenCalled());
    const [url, init] = stub.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/^\/api\/v1\/history\?/);
    expect((init.headers as Record<string, string>)["Authorization"]).toBe("Bearer tok-a");
    expect(init.cache).toBe("no-store");
  });

  it.each([
    ["specialist", SPECIALIST_A, "My evaluations"],
    ["analyst", ANALYST, "Shared history"],
    ["admin", ADMIN, "All evaluations"],
  ])("titles the page for the %s role", async (_role, user, title) => {
    seedSession(user, "tok");
    stubJson({ items: [], total: 0, limit: 20, offset: 0 });
    renderPage();
    expect(await screen.findByRole("heading", { name: title })).toBeInTheDocument();
  });

  it("does not show a 403 as an empty history", async () => {
    seedSession(SPECIALIST_A, "tok-a");
    stubStatus(403, JSON.stringify({ detail: "forbidden" }));
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelector(".hist-error")).not.toBeNull());
    expect(container.querySelector(".hist-error")?.textContent).toContain("not available for your role");
    expect(container.textContent).not.toContain("No evaluations match the current filters.");
    expect(header(container)).not.toMatch(/\b0 evaluations/);
  });

  it("names a variant so it can be distinguished from its original", async () => {
    stubJson({items:[{...row(9,70),name:"Вариант — wind",variant_of_evaluation_id:7}],total:1,limit:20,offset:0});
    const {container}=renderPage();
    await waitFor(()=>expect(container.querySelector(".hist-item")).not.toBeNull());
    expect(container.querySelector(".hist-project")?.textContent).toBe("Вариант — windEvaluation #9 · Europe · Variant of #7");
  });

  it.each([null, "7", 0, -1, 7.5, 9, Number.MAX_SAFE_INTEGER + 1])(
    "refuses an ambiguous or duplicate record ID (%j)", async id => {
      stubJson({ items: [row(9, 70), { ...row(7, 70), id, name: "Unverified row" }], total: 2, limit: 20, offset: 0 });
      const { container } = renderPage();
      expect(await screen.findByText(/Could not verify the evaluation IDs/)).toBeVisible();
      expect(container.querySelector(".hist-item")).toBeNull();
      expect(screen.queryByText("Unverified row")).not.toBeInTheDocument();
      expect(screen.queryByText(/No evaluations match/)).not.toBeInTheDocument();
    },
  );

  it("distinguishes same-named evaluations by ID and opens the selected variant", async () => {
    stubJson({ items: [
      { ...row(7, 70), name: "Wind", region: "Europe" },
      { ...row(9, 70), name: "Wind", region: "Europe", variant_of_evaluation_id: 7 },
    ], total: 2, limit: 20, offset: 0 });
    const user = userEvent.setup();
    const { container } = renderWithQuery(
      <MemoryRouter><HistoryPage /><LocationProbe /></MemoryRouter>,
    );
    await waitFor(() => expect(container.querySelectorAll(".hist-item")).toHaveLength(2));
    const buttons = screen.getAllByRole("button", { name: /Wind/ });
    expect(buttons[0].textContent).toContain("Evaluation #7");
    expect(buttons[1].textContent).toContain("Evaluation #9");
    expect(buttons[1].textContent).toContain("Variant of #7");

    await user.click(buttons[1]);
    expect(screen.getByTestId("location").textContent).toBe("/evaluate?snapshot=9");
  });

  it("keeps all rows and marks each invalid percentage before formatting", async () => {
    const items = [0, 100, -0.01, 100.01, "90", null].map((value, i) => ({
      ...row(i + 1, 65), success_probability: value,
    }));
    stubJson({ items, total: items.length, limit: 20, offset: 0 });
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelectorAll(".hist-item")).toHaveLength(items.length));
    const percentages = Array.from(container.querySelectorAll(".hist-item"), item => item.children[3].textContent);
    expect(percentages).toEqual(["0%", "100%", "Invalid probability", "Invalid probability", "Invalid probability", "—"]);
    expect(header(container)).toContain("page average score 65.0");
  });

  it("renders a row whose nullable columns are all null", async () => {
    stubJson({
      items: [{ id: 9, name: null, budget: null, co2_reduction: null, social_impact: null, duration_months: null,
        total_score: null, environment_score: null, social_score: null, economic_score: null,
        success_probability: null, recommendation: null, risk_level: null, region: null, lat: null, lon: null,
        created_at: null }],
      total: 1, limit: 20, offset: 0,
    });
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelector(".hist-item")).not.toBeNull());
    const cells = Array.from(container.querySelector(".hist-item")!.children).map((c) => c.textContent);
    expect(cells).toEqual(["—", "Unnamed evaluationEvaluation #9 · —", "—", "—", "—", "—", "—"]);
  });
});
