/**
 * The chat list when the request fails.
 *
 * `/copilot/sessions` answers 200 with a `sessions` list; a failed request has
 * no answer. The sidebar read `query.data ?? []` and gated its empty state only
 * on "not loading", so a failure told the user "No chats yet" -- that their
 * history is empty, when it could not be read. Absent and empty are different
 * answers (#236).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { screen, waitFor } from "@testing-library/react";

import { SessionsSidebar } from "./SessionsSidebar";
import { renderWithQuery } from "@/test/utils";
import { stubJson, stubStatus } from "@/test/http";

const renderSidebar = () =>
  renderWithQuery(<SessionsSidebar currentId={null} onSelect={() => {}} onNew={() => {}} />);

const listText = (c: HTMLElement) => c.querySelector(".sessions-list")?.textContent ?? "";

describe("SessionsSidebar", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    try { localStorage.clear(); } catch { /* not fatal */ }
  });

  it("does not say there are no chats when the list could not be read", async () => {
    stubStatus(503);
    const { container } = renderSidebar();
    // "Loading…" is on screen until the request settles; wait for it to go.
    await waitFor(() => expect(listText(container)).not.toContain("Loading"));
    expect(listText(container)).not.toContain("No chats yet");
    expect(listText(container)).toMatch(/could not load/i);
  });

  it("shows a sign-in message when the server answers 401 (GHSA-jmpv-7wjf-87q9)", async () => {
    stubStatus(401);
    const { container } = renderSidebar();
    await waitFor(() => expect(listText(container)).not.toContain("Loading"));
    expect(listText(container)).toContain("Sign in to see your chats");
    expect(listText(container)).not.toContain("No chats yet");
    expect(listText(container)).not.toContain("Could not load");
  });

  // Controls: the true empty state, and a real list, are unchanged.
  it("still says there are no chats when the server says so", async () => {
    stubJson({ sessions: [] });
    const { container } = renderSidebar();
    await waitFor(() => expect(listText(container)).toContain("No chats yet"));
  });

  it("lists the chats the server returns", async () => {
    stubJson({ sessions: [{ id: "s-1", title: "Solar farm in Sweden", updated_at: "2026-09-20T10:00:00Z", message_count: 4 }] });
    const { container } = renderSidebar();
    await waitFor(() => expect(listText(container)).toContain("Solar farm in Sweden"));
    expect(listText(container)).not.toContain("No chats yet");
  });
});

it.each([[null], [{id:"x"}, {id:"x"}], [{id:"x", title:{}}]])("rejects malformed or duplicate chat rows %#", async (...sessions) => {
  stubJson({sessions});
  renderSidebar();
  expect(await screen.findByText("Could not read sessions")).toBeVisible();
  expect(screen.queryByRole("button", {name:"Delete chat"})).toBeNull();
});

it("keeps a chat on cancelled or unconfirmed deletion and supports a manual refresh", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
  const onDeleted = vi.fn();
  const response = { sessions: [{ id: "s-1", title: "Test session", updated_at: "invalid" }] };
  const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
    Response.json(init?.method === "DELETE" ? {deleted:true, id:"someone-else"} : response));
  vi.stubGlobal("fetch", fetch);
  try {
    renderWithQuery(<SessionsSidebar currentId="s-1" onSelect={() => {}} onNew={() => {}} onDeleted={onDeleted} />);
    const del = await screen.findByRole("button", {name:"Delete chat"});
    expect(screen.getByText("Time unknown")).toBeVisible();
    await userEvent.click(del);
    expect(fetch).toHaveBeenCalledTimes(1);
    await userEvent.click(del);
    expect(await screen.findByRole("alert")).toHaveTextContent("Deletion unconfirmed");
    expect(onDeleted).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button",{name:"Refresh chats"}));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(fetch).toHaveBeenCalledTimes(3);
  } finally {
    vi.unstubAllGlobals();
    confirm.mockRestore();
  }
});
