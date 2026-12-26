import { ADMIN, renderWithQuery } from "@/test/utils";
import { useAuth } from "@/store/auth";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import WebhooksPage from "./WebhooksPage";

const sub = { id: 1, url: "https://hook.example.com/a", event_type: "subscription", active: true, created_at: "2026-05-01T00:00:00Z" };
const event = { id: 9, subscription_id: 1, event_type: "drift", status_code: 204, ok: true, created_at: "2026-05-02T12:34:56Z" };

function deliveries(rows: unknown) {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return new Response(JSON.stringify(url.includes("/deliveries") ? rows : [sub]), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
}

describe("webhook delivery records", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAuth.setState({ user: ADMIN });
  });

  it.each([
    ["500 with ok true", { ...event, status_code: 500 }],
    ["200 with ok false", { ...event, status_code: 200, ok: false }],
    ["null with ok true", { ...event, status_code: null }],
    ["out of range code", { ...event, status_code: 700 }],
    ["invalid calendar date", { ...event, created_at: "2026-02-31T12:00:00Z" }],
    ["date without timezone", { ...event, created_at: "2026-05-02T12:00:00" }],
    ["missing HTTP status field", { ...event, status_code: undefined, ok: false }],
    ["duplicate IDs", [event, { ...event, event_type: "another" }]],
  ])("rejects %s without showing a delivery or empty state", async (_label, row) => {
    deliveries(Array.isArray(row) ? row : [row]);
    renderWithQuery(<WebhooksPage />);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/deliveries/i));
    expect(screen.queryByText("No deliveries yet")).not.toBeInTheDocument();
    expect(screen.getByText("subscription")).toBeVisible();
    expect(screen.queryByText("drift")).not.toBeInTheDocument();
  });

  it.each([
    [{ ...event, status_code: 204, ok: true }, "204", "HTTP accepted"],
    [{ ...event, status_code: 503, ok: false }, "503", "HTTP rejected"],
    [{ ...event, status_code: null, ok: false }, "—", "No HTTP status"],
  ])("renders valid delivery %#", async (row, status, result) => {
    deliveries([row]);
    renderWithQuery(<WebhooksPage />);
    await waitFor(() => expect(screen.getByText(status)).toBeInTheDocument());
    expect(screen.getByText(result)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("2026-05-02 12:34:56 UTC")).toBeInTheDocument();
  });
});
