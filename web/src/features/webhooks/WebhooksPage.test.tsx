import { ADMIN } from "@/test/utils";
import { useAuth } from "@/store/auth";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import WebhooksPage from "./WebhooksPage";
import { renderWithQuery } from "@/test/utils";

const SUBS = [
  { id: 1, url: "https://hook.example.com/a", event_type: "drift", active: true, created_at: "2026-05-01T00:00:00Z" },
];
const DELS = [
  { id: 9, subscription_id: 1, event_type: "drift", status_code: 200, ok: true, error: "", created_at: "2026-05-02T00:00:00Z" },
];

/** Route each webhook endpoint to a caller-supplied handler. */
function stubFetch(
  handler: (url: string, method: string) => { ok: boolean; status: number; body: unknown },
) {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const { ok, status, body } = handler(url, init?.method ?? "GET");
    // A real Response: the page now reads through the shared transport, which
    // reads an error body as text. A body of null stands for "nothing parseable
    // came back", which is what a 502 from a proxy looks like.
    expect(ok).toBe(status >= 200 && status < 300);
    return new Response(body === null ? "" : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

describe("WebhooksPage with TanStack Query", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAuth.setState({ user: ADMIN });
    stubFetch((url) => ({ ok: true, status: 200, body: url.includes("/deliveries") ? DELS : SUBS }));
  });

  it("renders subscriptions and deliveries once the queries settle", async () => {
    renderWithQuery(<WebhooksPage />);

    await waitFor(() => expect(screen.getByText("https://hook.example.com/a")).toBeInTheDocument());
    expect(screen.getByRole("heading", {name: "Subscriptions"})).toBeInTheDocument();
    expect(screen.getByText("Recent deliveries")).toBeInTheDocument();
  });

  it("shows empty states when both endpoints return nothing", async () => {
    stubFetch(() => ({ ok: true, status: 200, body: [] }));
    renderWithQuery(<WebhooksPage />);

    await waitFor(() => expect(screen.getByText("No subscriptions yet")).toBeInTheDocument());
    expect(screen.getByText("No deliveries yet")).toBeInTheDocument();
  });

  it("does not present a failed request as an empty list", async () => {
    stubFetch(() => {
      throw new Error("network down");
    });
    renderWithQuery(<WebhooksPage />);

    await waitFor(() => expect(screen.getAllByText(/unavailable/)).toHaveLength(2));
    expect(screen.queryByText("No subscriptions yet")).not.toBeInTheDocument();
    expect(screen.queryByText("No deliveries yet")).not.toBeInTheDocument();
  });

  it("issues one request per query key and does not refetch in a loop", async () => {
    renderWithQuery(<WebhooksPage />);
    await waitFor(() => expect(screen.getByText("https://hook.example.com/a")).toBeInTheDocument());

    const calls = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
    await new Promise((r) => setTimeout(r, 150));
    expect((globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(calls);
    expect(calls).toBe(2);
  });

  // ------------------------------------------------------- failure is not success
  //
  // fetch resolves for 4xx and 5xx, and .json() on a `{"detail": ...}` body
  // succeeds. Before these, that body became the query's data and the POST read
  // `secret` off it -- so every one of these cases looked like it had worked.

  it("says so when the subscriptions request is refused, instead of showing an empty list", async () => {
    stubFetch(() => ({ ok: false, status: 403, body: { detail: "admin token required" } }));
    renderWithQuery(<WebhooksPage />);

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Administrator access is required"));
    // The empty state alone would be indistinguishable from having no webhooks.
    expect(screen.getByText(/Could not load webhooks/)).toBeInTheDocument();
  });

  it("does not crash when a refused request returns an object where a list was expected", async () => {
    // Asserting on the heading alone would not discriminate: it renders before
    // the bad data arrives, so the assertion passes and the crash happens after.
    // React reports an uncaught render error through console.error, so that is
    // what gets watched.
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args) => {
      errors.push(args.map(String).join(" "));
    });
    try {
      stubFetch(() => ({ ok: false, status: 400, body: { detail: "bad request" } }));
      renderWithQuery(<WebhooksPage />);

      await waitFor(() => expect(screen.getAllByText(/unavailable/)).toHaveLength(2));
      // subs.map on an object threw and took the whole page down with it.
      expect(errors.filter((e) => e.includes("is not a function"))).toEqual([]);
      // A refused list is not an empty one.
      expect(screen.queryByText("No subscriptions yet")).not.toBeInTheDocument();
    } finally {
      spy.mockRestore();
    }
  });

  it("reports a rejected subscription and keeps the url in the box", async () => {
    stubFetch((url, method) =>
      method === "POST"
        ? { ok: false, status: 422, body: { detail: "url must be https" } }
        : { ok: true, status: 200, body: url.includes("/deliveries") ? DELS : SUBS },
    );
    renderWithQuery(<WebhooksPage />);
    await waitFor(() => expect(screen.getByRole("heading", {name: "Subscriptions"})).toBeInTheDocument());

    const box = screen.getByPlaceholderText("https://your-endpoint.com/hook");
    await userEvent.type(box, "http://insecure.example.com/hook");
    await userEvent.click(screen.getByRole("button", { name: "Subscribe" }));

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Use a valid HTTPS URL"));
    expect(box).toHaveValue("http://insecure.example.com/hook");
    expect(screen.queryByText(/shown once/)).not.toBeInTheDocument();
  });

  it("shows the secret once and clears the box when the subscription is accepted", async () => {
    stubFetch((url, method) =>
      method === "POST"
        ? { ok: true, status: 201, body: { ...SUBS[0], url: "https://hook.example.com/b", id: 2, secret: "whsec_abc123" } }
        : { ok: true, status: 200, body: url.includes("/deliveries") ? DELS : SUBS },
    );
    renderWithQuery(<WebhooksPage />);
    await waitFor(() => expect(screen.getByRole("heading", {name: "Subscriptions"})).toBeInTheDocument());

    const box = screen.getByPlaceholderText("https://your-endpoint.com/hook");
    await userEvent.type(box, "https://hook.example.com/b");
    await userEvent.click(screen.getByRole("button", { name: "Subscribe" }));

    await waitFor(() => expect(screen.getByText("whsec_abc123")).toBeInTheDocument());
    expect(box).toHaveValue("");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", {name:"Hide secret"}));
    expect(screen.queryByText("whsec_abc123")).toBeNull();
  });

  it("does not present a missing secret as a secret", async () => {
    stubFetch((url, method) =>
      method === "POST"
        ? { ok: true, status: 201, body: { id: 2 } }
        : { ok: true, status: 200, body: url.includes("/deliveries") ? DELS : SUBS },
    );
    renderWithQuery(<WebhooksPage />);
    await waitFor(() => expect(screen.getByRole("heading", {name: "Subscriptions"})).toBeInTheDocument());

    await userEvent.type(screen.getByPlaceholderText("https://your-endpoint.com/hook"), "https://h.example/c");
    await userEvent.click(screen.getByRole("button", { name: "Subscribe" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/creation unconfirmed/i);
    expect(screen.getByLabelText("Webhook destination")).toHaveValue("https://h.example/c");
    expect(screen.queryByText(/shown once/)).not.toBeInTheDocument();
  });

  it("reports a refused delete rather than leaving the row unexplained", async () => {
    stubFetch((url, method) =>
      method === "DELETE"
        ? { ok: false, status: 404, body: { detail: "no such subscription" } }
        : { ok: true, status: 200, body: url.includes("/deliveries") ? DELS : SUBS },
    );
    renderWithQuery(<WebhooksPage />);
    await waitFor(() => expect(screen.getByText("https://hook.example.com/a")).toBeInTheDocument());

    vi.spyOn(window, "confirm").mockReturnValueOnce(true);
    await userEvent.click(screen.getByRole("button", { name: "delete" }));

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Subscription not found"));
  });

  it("falls back to the status when a refusal carries no detail", async () => {
    stubFetch((url, method) =>
      method === "DELETE"
        ? { ok: false, status: 502, body: null }
        : { ok: true, status: 200, body: url.includes("/deliveries") ? DELS : SUBS },
    );
    renderWithQuery(<WebhooksPage />);
    await waitFor(() => expect(screen.getByText("https://hook.example.com/a")).toBeInTheDocument());

    vi.spyOn(window, "confirm").mockReturnValueOnce(true);
    await userEvent.click(screen.getByRole("button", { name: "delete" }));

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("502"));
  });

  it("disables Subscribe until a url is entered", async () => {
    renderWithQuery(<WebhooksPage />);
    await waitFor(() => expect(screen.getByRole("heading", {name: "Subscriptions"})).toBeInTheDocument());

    expect(screen.getByRole("button", { name: "Subscribe" })).toBeDisabled();
  });

  it("shows a sign-in message when the server answers 401 (GHSA-jmpv-7wjf-87q9)", async () => {
    stubFetch(() => ({ ok: false, status: 401, body: { detail: "Unauthorized" } }));
    renderWithQuery(<WebhooksPage />);

    await waitFor(() => expect(screen.getAllByText(/unavailable/)).toHaveLength(2));
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Could not load webhooks: Sign in to view webhook subscriptions");
    expect(screen.queryByText("No subscriptions yet")).not.toBeInTheDocument();
    expect(screen.getAllByText(/unavailable/)).toHaveLength(2);
  });

  it("does not issue DELETE when the administrator cancels", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false);
    renderWithQuery(<WebhooksPage />);
    await userEvent.click(await screen.findByRole("button", { name: "delete" }));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("#1"));
    expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(0);
    expect(screen.getByText(SUBS[0].url)).toBeVisible();
  });

  it.each([{deleted: 2}, {deleted: true}, {}, null])("refuses an ambiguous deletion %j", async body => {
    vi.spyOn(window, "confirm").mockReturnValueOnce(true);
    stubFetch((url, method) => ({
      ok: true, status: 200, body: method === "DELETE" ? body : url.endsWith("/deliveries") ? DELS : SUBS,
    }));
    renderWithQuery(<WebhooksPage />);
    await userEvent.click(await screen.findByRole("button", { name: "delete" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/deletion unconfirmed/i);
    await userEvent.click(screen.getByRole("button", { name: "Refresh subscriptions" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(1);
  });

  it("refreshes the list on a confirmed deletion", async () => {
    vi.spyOn(window, "confirm").mockReturnValueOnce(true);
    let deleted = false;
    stubFetch((url, method) => {
      if (method === "DELETE") {
        deleted = true;
        return {ok:true, status:200, body:{deleted:1}};
      }
      return {ok:true, status:200, body:url.endsWith("/deliveries") ? DELS : deleted ? [] : SUBS};
    });
    renderWithQuery(<WebhooksPage />);
    await userEvent.click(await screen.findByRole("button", {name:"delete"}));
    expect(await screen.findByText("No subscriptions yet")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    [200, {id:0}], [200, {secret:"  "}], [200, {url:"https://other.example/"}],
    [200, {active:false}], [200, {event_type:"other"}], [202, {}], [206, {}],
  ] as const)("keeps the input for an invalid receipt %i %j", async (status, partial) => {
    const destination = "https://hook.example.com/b";
    stubFetch((url, method) => method === "POST"
      ? {ok:true, status, body:{...SUBS[0], id:2, url:destination, secret:"untrusted-value", ...partial}}
      : {ok:true, status:200, body:url.endsWith("/deliveries") ? DELS : SUBS});
    renderWithQuery(<WebhooksPage />);
    const input = screen.getByLabelText("Webhook destination");
    await userEvent.type(input, destination);
    await userEvent.click(screen.getByRole("button", {name:"Subscribe"}));
    expect(await screen.findByRole("alert")).toHaveTextContent(/creation unconfirmed/i);
    expect(input).toHaveValue(destination);
    expect(screen.queryByText("untrusted-value")).toBeNull();
    expect(screen.getByRole("button", {name:"Subscribe"})).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Refresh subscriptions" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  });
});
