import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
vi.mock("@/api/mock", async (original) => ({ ...await original<typeof import("@/api/mock")>(), isMock: false }));
import HistoryPage from "./HistoryPage";
import { jsonResponse, renderWithQuery, routeFetch, seedSession, SPECIALIST_A } from "@/test/utils";
import { callsOf, stubStatus } from "@/test/http";

describe("UTC history calendar filters", () => {
  beforeEach(() => { vi.restoreAllMocks(); seedSession(SPECIALIST_A, "synthetic-token"); });
  it("explains a refused date range without reporting zero matching rows", async () => {
    stubStatus(422);
    renderWithQuery(<MemoryRouter><HistoryPage /></MemoryRouter>);
    expect(await screen.findByText(/Choose a valid UTC date range/)).toBeVisible();
    expect(screen.queryByText("No evaluations match the current filters.")).not.toBeInTheDocument();
  });

  it.each([
    ["MED", { risk_level: "Low" }],
    ["MED", { risk_level: null }],
    ["from", { saved_at_utc: null, created_at: "2026-12-03T10:00:00Z" }],
    ["from", { saved_at_utc: "2026-12-02T23:59:59.999999Z" }],
    ["through", { saved_at_utc: "2026-12-04T00:00:00+00:00" }],
    ["through", { saved_at_utc: "2026-02-31T12:00:00Z" }],
  ] as const)("withholds a %s page with a mismatched row %j until a valid retry", async (filter, mismatch) => {
    const key = filter === "MED" ? "risk_level" : filter === "from" ? "date_from" : "date_to";
    const seen: (string | null)[] = [];
    routeFetch([["GET", /^\/api\/v1\/history\?/, ({ url }) => {
      const params = new URL(url, "http://localhost").searchParams;
      const row = { id: 1, total_score: 60, risk_level: "Med", saved_at_utc: "2026-12-03T00:00:00+00:00" };
      if (!params.has(key)) return jsonResponse({ items: [row], total: 1, limit: 20, offset: 0 });
      seen.push(params.get(key));
      const second = { id: 2, total_score: 80, risk_level: "medium", saved_at_utc: "2026-12-03T23:59:59.999999Z" };
      const items = [row, seen.length === 1 ? { ...second, ...mismatch, name: "Out of scope" }
        : { ...second, name: "Verified" }];
      return jsonResponse({ items, total: 2, limit: 20, offset: 0 });
    }]]);
    renderWithQuery(<MemoryRouter><HistoryPage /></MemoryRouter>);
    await screen.findByText("1 evaluation");
    if (filter === "MED") fireEvent.click(screen.getByRole("button", { name: filter }));
    else fireEvent.change(screen.getByLabelText(`Saved ${filter} (UTC)`), { target: { value: "2026-12-03" } });

    await waitFor(() => expect(screen.queryByRole("alert") || screen.queryByText("Out of scope")).toBeTruthy());
    expect(screen.queryByText("Out of scope")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("Some evaluations do not match the selected filters");
    expect(screen.getByText("page average score —")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retry history" }));
    expect(await screen.findByText("Verified")).toBeVisible();
    expect(screen.getByText("page average score 70.0")).toBeVisible();
    const expected = filter === "MED" ? "MED" : "2026-12-03";
    expect(seen).toEqual([expected, expected]);
  });

  function renderHistory(total: number) {
    const fetch = routeFetch([["GET", /^\/api\/v1\/history\?/, ({ url }) => {
      const params = new URL(url, "http://localhost").searchParams;
      const offset = Number(params.get("offset"));
      const count = params.has("date_from") || params.has("date_to") ? 1 : total;
      const items = Array.from({ length: Math.min(20, count - offset) }, (_, i) => ({
        id: offset + i + 1, saved_at_utc: "2026-12-03T23:59:59.999999Z", risk_level: params.get("risk_level"),
      }));
      return jsonResponse({ items, total: count, limit: 20, offset });
    }]]);
    renderWithQuery(<MemoryRouter><HistoryPage /></MemoryRouter>);
    return () => new URL(callsOf(fetch).at(-1)?.url ?? "", "http://localhost").searchParams;
  }

  it("distinguishes browser date hints from a real one-sided or two-sided filter after Reset", async () => {
    renderHistory(3);
    await screen.findByText("3 evaluations");
    expect(screen.getByText("All dates · no date filter")).toBeVisible();
    expect(screen.getAllByText("Any date")).toHaveLength(2);
    const from = screen.getByLabelText("Saved from (UTC)");
    const through = screen.getByLabelText("Saved through (UTC)");
    fireEvent.change(through, { target: { value: "2026-12-03" } });
    expect(screen.getByText("Through 2026-12-03 (UTC) · no start date")).toBeVisible();
    expect(screen.getByText("Any date")).toBeVisible();
    await screen.findByText("1 evaluation");
    fireEvent.change(from, { target: { value: "2026-12-01" } });
    expect(screen.getByText("Selected dates · 2026-12-01 to 2026-12-03 (UTC)")).toBeVisible();
    expect(screen.queryByText("Any date")).toBeNull();
    fireEvent.change(through, { target: { value: "" } });
    expect(screen.getByText("From 2026-12-01 (UTC) · no end date")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(screen.getByText("All dates · no date filter")).toBeVisible();
    expect(await screen.findByText("3 evaluations")).toBeVisible();
  });

  it("starts at the first page when a date is applied on the second page", async () => {
    const params = renderHistory(21);
    await screen.findByText("Page 1 / 2");
    const next = screen.getByRole("button", { name: /Next/ });
    expect(next).toBeEnabled();
    fireEvent.click(next);
    await screen.findByText("Page 2 / 2");
    expect(params().get("offset")).toBe("20");
    fireEvent.change(screen.getByLabelText("Saved from (UTC)"), { target: { value: "2026-12-03" } });
    await screen.findByText("Page 1 / 1");
    expect(params().get("date_from")).toBe("2026-12-03");
    expect(params().get("offset")).toBe("0");
  });

  it("sends exact UTC dates and clears both before applying a risk filter", async () => {
    const params = renderHistory(1);
    await screen.findByText("Page 1 / 1");
    fireEvent.change(screen.getByLabelText("Saved from (UTC)"), { target: { value: "2026-12-03" } });
    fireEvent.change(screen.getByLabelText("Saved through (UTC)"), { target: { value: "2026-12-03" } });
    await waitFor(() => expect(params().get("date_to")).toBe("2026-12-03"));
    expect(params().get("date_from")).toBe("2026-12-03");
    expect(screen.getByText(/Older records with an unknown save time/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(screen.getByLabelText("Saved through (UTC)")).toHaveValue("");
    expect(screen.getByLabelText("Saved from (UTC)")).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "HIGH" }));
    await waitFor(() => expect(params().get("risk_level")).toBe("HIGH"));
    expect(params().has("date_from")).toBe(false);
    expect(params().has("date_to")).toBe(false);
    expect(screen.getByRole("button", { name: "HIGH" })).toHaveAttribute("aria-pressed", "true");
  });
});
