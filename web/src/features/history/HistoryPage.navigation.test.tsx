import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { createAppQueryClient } from "@/app/queryClient";
import { useAuth } from "@/store/auth";
import { jsonResponse, renderWithQuery, routeFetch, seedSession, SPECIALIST_A, SPECIALIST_B } from "@/test/utils";
import HistoryPage from "./HistoryPage";

vi.mock("@/api/mock", async (orig) => ({ ...await orig<typeof import("@/api/mock")>(), isMock: false }));

function Snapshot() {
  const navigate = useNavigate();
  const location = useLocation();
  return <>
    <output>{JSON.stringify([location.pathname, location.search, location.state])}</output>
    <button onClick={() => navigate(-1)}>Go back</button>
    <button onClick={() => navigate("/history")}>New visit</button>
  </>;
}

function start() {
  const requests: string[] = [];
  routeFetch([["GET", /^\/api\/v1\/history\?/, ({ url }) => {
    const params = new URL(url, "http://localhost").searchParams;
    requests.push(params.toString());
    const offset = Number(params.get("offset"));
    const items = Array.from({ length: Math.min(20, 21 - offset) }, (_, index) => ({
      id: offset + index + 1, name: "Site " + (offset + index + 1),
      region: "Europe", risk_level: "Low", saved_at_utc: "2026-12-03T11:00:00Z",
    }));
    return jsonResponse({ items, total: 21, limit: 20, offset });
  }]]);
  renderWithQuery(
    <MemoryRouter initialEntries={["/history"]}>
      <Routes>
        <Route path="/history" element={<HistoryPage />} />
        <Route path="/evaluate" element={<Snapshot />} />
      </Routes>
    </MemoryRouter>, { queryClient: createAppQueryClient() },
  );
  return requests;
}

async function openLast() {
  await screen.findByText("Site 1");
  fireEvent.change(screen.getByLabelText("Filter by region"), { target: { value: "Eur" } });
  fireEvent.change(screen.getByLabelText("Saved from (UTC)"), { target: { value: "2026-12-03" } });
  fireEvent.click(screen.getByRole("button", { name: "LOW" }));
  await screen.findByText("Site 1");
  fireEvent.click(screen.getByRole("button", { name: /Next/ }));
  fireEvent.click(await screen.findByText("Site 21"));
  expect(await screen.findByText('["/evaluate","?snapshot=21",null]')).toBeVisible();
}

describe("history view after opening a saved assessment", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    seedSession(SPECIALIST_A, "test-a");
  });

  it("restores the filtered page on Back without putting filters in browser history", async () => {
    start();
    await openLast();
    fireEvent.click(screen.getByText("Go back"));
    expect(screen.getByLabelText("Filter by region")).toHaveValue("Eur");
    expect(screen.getByLabelText("Saved from (UTC)")).toHaveValue("2026-12-03");
    expect(screen.getByRole("button", { name: "LOW" })).toHaveAttribute("aria-pressed", "true");
    expect(await screen.findByText("Page 2 / 2")).toBeVisible();
    expect(screen.getByText("Site 21")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(await screen.findByText("Page 1 / 2")).toBeVisible();
    expect(screen.getByLabelText("Filter by region")).toHaveValue("");
  });

  it.each(["new visit", "other account", "same account after login"])("discards filters for a %s", async mode => {
    const requests = start();
    await openLast();
    requests.length = 0;
    if (mode !== "new visit") {
      await act(async () => {
        await useAuth.getState().logout();
        seedSession(mode === "other account" ? SPECIALIST_B : SPECIALIST_A, "new-session");
      });
    }
    fireEvent.click(screen.getByText(mode === "new visit" ? "New visit" : "Go back"));
    expect(await screen.findByText("Page 1 / 2")).toBeVisible();
    expect(screen.getByLabelText("Filter by region")).toHaveValue("");
    expect(screen.getByLabelText("Saved from (UTC)")).toHaveValue("");
    expect(screen.getByRole("button", { name: "LOW" })).toHaveAttribute("aria-pressed", "false");
    expect(requests.some(url => /region=|date_from=|risk_level=|offset=20/.test(url))).toBe(false);
  });
});
