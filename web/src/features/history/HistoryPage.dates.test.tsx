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
  it("sends complete calendar dates, clears dates and resets pagination", async () => {
    const fetch = routeFetch([["GET", /^\/api\/v1\/history\?/, ({ url }) => {
      const offset = Number(new URL(url, "http://localhost").searchParams.get("offset"));
      const items = Array.from({ length: 20 }, (_, i) => ({ id: offset + i + 1 }));
      return jsonResponse({ items, total: 40, limit: 20, offset });
    }]]);
    renderWithQuery(<MemoryRouter><HistoryPage /></MemoryRouter>);
    await waitFor(() => expect(screen.getByRole("button", { name: /Next/ })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: /Next/ }));
    await waitFor(() => expect(callsOf(fetch).at(-1)?.url).toContain("offset=20"));
    fireEvent.change(screen.getByLabelText("Saved from (UTC)"), { target: { value: "2026-12-03" } });
    await waitFor(() => expect(callsOf(fetch).at(-1)?.url).toContain("date_from=2026-12-03"));
    expect(callsOf(fetch).at(-1)?.url).toContain("offset=0");
    fireEvent.change(screen.getByLabelText("Saved through (UTC)"), { target: { value: "2026-12-03" } });
    await waitFor(() => expect(callsOf(fetch).at(-1)?.url).toContain("date_to=2026-12-03"));
    expect(callsOf(fetch).at(-1)?.url).not.toContain("T23");
    expect(screen.getByText(/Older records with an unknown save time/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    await waitFor(() => expect(screen.getByLabelText("Saved through (UTC)")).toHaveValue(""));
    expect(screen.getByLabelText("Saved from (UTC)")).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "HIGH" }));
    await waitFor(() => expect(callsOf(fetch).at(-1)?.url).toContain("risk_level=HIGH"));
    expect(callsOf(fetch).at(-1)?.url).not.toContain("date_");
    expect(screen.getByRole("button", { name: "HIGH" })).toHaveAttribute("aria-pressed", "true");
  });
});
