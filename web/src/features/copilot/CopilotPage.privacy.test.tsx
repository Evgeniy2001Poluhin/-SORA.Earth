import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient } from "@tanstack/react-query";

import { CopilotPage } from "./CopilotPage";
import { deferred, renderWithQuery, seedSession } from "@/test/utils";
import { useAuth } from "@/store/auth";

const ACCOUNT_A = { user_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", username: "analyst-a", role: "analyst" as const };
const ACCOUNT_B = { user_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", username: "analyst-b", role: "analyst" as const };
const TITLE_A = "Synthetic A private chat title";
const TEXT_A = "Synthetic A private saved answer";

function installBackend(listB?: () => Promise<Response>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/copilot/sessions")) {
      return listB && useAuth.getState().user?.user_id === ACCOUNT_B.user_id ? listB() : Response.json({ sessions: [{ id: "chat-a", title: TITLE_A, updated_at: "2026-01-01T00:00:00Z" }] });
    }
    if (url.endsWith("/copilot/sessions/chat-a")) {
      return Response.json({ id: "chat-a", messages: [{ role: "assistant", content: TEXT_A }] });
    }
    throw new Error("Unexpected request: " + url);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("CopilotPage privacy across accounts", () => {
  beforeEach(() => {
    useAuth.setState({ phase: "ready", user: null, token: null });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("hides account A's cached chat and open answer while account B's list is pending", async () => {
    seedSession(ACCOUNT_A, "synthetic-token-a");
    const listB = deferred<Response>();
    installBackend(() => listB.promise);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 60_000, staleTime: 60_000 } } });
    renderWithQuery(<CopilotPage />, { queryClient });

    await userEvent.click(await screen.findByRole("button", { name: /Synthetic A private chat title/ }));
    expect(await screen.findByText(TEXT_A)).toBeVisible();

    expect(screen.getByText("Your chat history.")).toBeVisible();
    // Keep the same mounted page and query client. A's query is still fresh.
    await act(async () => {
      seedSession(ACCOUNT_B, "synthetic-token-b");
    });
    expect(queryClient.getDefaultOptions().queries?.staleTime).toBe(60_000);
    expect(screen.queryByText(TITLE_A)).toBeNull();
    expect(screen.queryByText(TEXT_A)).toBeNull();
    expect(screen.getByText("Loading…")).toBeVisible();

    await act(async () => { listB.resolve(Response.json({ sessions: [] })); });
    await waitFor(() => expect(screen.getByText("No chats yet")).toBeVisible());
    expect(screen.queryByText(TITLE_A)).toBeNull();
    expect(screen.queryByText(TEXT_A)).toBeNull();
  });

  it("removes the sidebar and open answer when the account becomes a guest", async () => {
    seedSession(ACCOUNT_A, "synthetic-token-a");
    installBackend();
    renderWithQuery(<CopilotPage />);

    await userEvent.click(await screen.findByRole("button", { name: /Synthetic A private chat title/ }));
    expect(await screen.findByText(TEXT_A)).toBeVisible();

    await act(async () => {
      useAuth.setState({ phase: "ready", user: null, token: null });
    });
    expect(screen.getByText("Guest session.")).toBeVisible();
    expect(document.querySelector(".sessions-sidebar")).toBeNull();
    expect(screen.queryByText(TITLE_A)).toBeNull();
    expect(screen.queryByText(TEXT_A)).toBeNull();
  });
});
