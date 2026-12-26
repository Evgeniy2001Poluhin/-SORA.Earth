/**
 * Export CSV: the whole history the account may read, through the shared
 * transport, and never a download for an account that has gone.
 *
 * app/api/evaluate.py export_csv ignores the page's filters and exports every
 * permitted row; the request carries none, and the button says "all". A CSV
 * that finishes downloading after a sign-out or account switch belongs to the
 * previous account, and must not be handed to the browser as a file.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { act } from "react";

vi.mock("@/api/mock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/mock")>();
  return { ...actual, isMock: false };
});

import HistoryPage from "./HistoryPage";
import { useAuth } from "@/store/auth";
import { callsOf } from "@/test/http";
import { SPECIALIST_A, SPECIALIST_B, deferred, jsonResponse, renderWithQuery, routeFetch, seedSession } from "@/test/utils";

vi.setConfig({ testTimeout: 15_000 });

const EMPTY = { items: [], total: 0, limit: 20, offset: 0 };
const EXPORT = "/api/v1/export/csv";
const HEADER = "ID,Name,Budget,CO2 Reduction,Social Impact,Duration (months),ESG Score,Environment,Social,Economic,Success Probability,Risk Level,Region,Date,Saved at (UTC)";
const CSV = HEADER + "\r\n1,Wind,100000,120,7,24,76,80,74,72,65,MED,Europe,2026-01-02,2026-01-02T00:00:00+00:00\r\n";
const csv = (
  body = CSV, status = 200, type = "text/csv; charset=utf-8", range = false,
  size: string | null = String(new TextEncoder().encode(body).length),
) => new Response(status === 204 ? null : body, {
  status,
  headers: {
    "Content-Type": type,
    ...(range ? { "Content-Range": "bytes 0-127/900" } : {}),
    ...(size === null ? {} : { "X-Sora-CSV-Bytes": size }),
  },
});

beforeEach(() => {
  vi.restoreAllMocks();
  seedSession(SPECIALIST_A, "tok-a");
  URL.createObjectURL = vi.fn(() => "blob:csv");
  URL.revokeObjectURL = vi.fn();
});

describe("Export CSV", () => {
  it("asks for the whole readable history, whatever the page filters say", async () => {
    // Capture the browser handoff synchronously. A blob alone does not prove
    // that a download link was ever attached and activated.
    const downloads: { href: string; name: string; attached: boolean }[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push({ href: this.href, name: this.download, attached: this.isConnected });
    });
    const stub = routeFetch([
      ["GET", /^\/api\/v1\/history\?/, () => jsonResponse(EMPTY)],
      ["GET", EXPORT, () => csv()],
    ]);
    renderWithQuery(<MemoryRouter><HistoryPage /></MemoryRouter>);
    const user = userEvent.setup();
    expect(screen.getByRole("button", { name: "Export CSV (all)" }))
      .toHaveAccessibleDescription(/all accessible evaluations.*filters/i);
    expect(screen.getByRole("button", { name: "Export CSV (all)" }))
      .toHaveAccessibleDescription(/Success Probability.*unvalidated.*0–100.*27\.5.*27\.5%/i);
    await user.type(screen.getByPlaceholderText("Region…"), "Europe");
    await user.click(screen.getByRole("button", { name: "HIGH" }));
    await user.click(screen.getByRole("button", { name: /Export CSV/ }));

    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledTimes(1));
    expect(downloads).toEqual([{ href: "blob:csv", name: "sora_earth_projects.csv", attached: true }]);
    expect(document.querySelector("a[download]")).toBeNull();
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:csv");
    const call = callsOf(stub).find((c) => c.url.startsWith(EXPORT))!;
    expect(call.url).toBe(EXPORT);
    expect(call.headers["Authorization"]).toBe("Bearer tok-a");
    expect((stub.mock.calls.find(([u]) => String(u) === EXPORT)![1] as RequestInit).cache).toBe("no-store");
  });

  it("preserves embedded quotes, line breaks, a split UTF-8 character and nullable cells", async () => {
    const prefix = HEADER + '\r\n1,"';
    const name = "a".repeat(65535 - prefix.length) + 'Я, ""A""\nB\r\nC';
    const body = prefix + name + '"' + ",".repeat(13) + "\r\n" + CSV.slice(HEADER.length + 2).replace("1,Wind", "2,Wind");
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    routeFetch([
      ["GET", /^\/api\/v1\/history\?/, () => jsonResponse(EMPTY)],
      ["GET", EXPORT, () => csv(body)],
    ]);
    renderWithQuery(<MemoryRouter><HistoryPage /></MemoryRouter>);
    await userEvent.click(screen.getByRole("button", { name: /Export CSV/ }));
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    expect(await (vi.mocked(URL.createObjectURL).mock.calls[0][0] as Blob).text()).toBe(body);
  });

  it("preserves sparse legacy rows, exact percentages and tiny inputs across chunks", async () => {
    const prefix = HEADER + "\r\n1,";
    const tail = ',1.25e+08,1.3e-07,7.875,12,100,0,50.2,45.1,';
    const name = "X".repeat(65535 - prefix.length - tail.length - 1);
    const body = prefix + name + tail + '"27.5",MED,Europe,,\r\n'
      + '2,"Legacy, row\nwith ""quotes""",' + Array(13).fill("").join(",") + "\r\n"
      + "3,Zero,0,0,0,0,0,0,0,0,0,LOW,,,\r\n"
      + "4,Full,42,1,1,1,1,1,1,1,100,HIGH,,,\r\n";
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    routeFetch([
      ["GET", /^\/api\/v1\/history\?/, () => jsonResponse(EMPTY)],
      ["GET", EXPORT, () => csv(body)],
    ]);
    renderWithQuery(<MemoryRouter><HistoryPage /></MemoryRouter>);
    await userEvent.click(screen.getByRole("button", { name: /Export CSV/ }));
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    const file = vi.mocked(URL.createObjectURL).mock.calls[0][0] as Blob;
    expect(await file.text()).toBe(body);
  });

  it("uses uncompressed UTF-8 bytes for a download with quoted fields", async () => {
    const body = CSV.replace("Wind", '"Парк, корпус 2"');
    const response = csv(body);
    response.headers.set("Content-Encoding", "gzip");
    response.headers.set("Content-Length", "117");
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    routeFetch([
      ["GET", /^\/api\/v1\/history\?/, () => jsonResponse(EMPTY)],
      ["GET", EXPORT, () => response],
    ]);
    renderWithQuery(<MemoryRouter><HistoryPage /></MemoryRouter>);
    await userEvent.click(screen.getByRole("button", { name: /Export CSV/ }));
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    const file = vi.mocked(URL.createObjectURL).mock.calls[0][0] as Blob;
    expect(await file.text()).toBe(body);
    expect(file.size).toBeGreaterThan(body.length);
  });

  it.each([
    ["pending", () => csv(CSV, 202)],
    ["no content", () => csv("", 204)],
    ["partial", () => csv(CSV, 206)],
    ["ranged", () => csv(CSV, 200, "text/csv", true)],
    ["wrong type", () => csv(CSV, 200, "text/html")],
    ["conflicting types", () => csv(CSV, 200, "text/csv; charset=utf-8, text/html")],
    ["empty", () => csv("")],
    ["unexpected columns", () => csv("ID,Name\n1,Wind\n")],
    ["HTML", () => csv("<html>sign in</html>\n")],
    ["JSON", () => csv('{"detail":"sensitive"}\n')],
    ["missing complete row", () => csv(HEADER + "\r\n", 200, "text/csv", false, String(CSV.length))],
    ["missing expected size", () => csv(CSV, 200, "text/csv", false, null)],
    ["conflicting sizes", () => csv(CSV, 200, "text/csv", false, CSV.length + ", " + CSV.length)],
    ["extra row", () => csv(CSV, 200, "text/csv", false, String(HEADER.length + 2))],
    ["character count", () => csv(CSV.replace("Wind", "Ветер"), 200, "text/csv", false, String(CSV.length + 1))],
    ["truncated", () => csv(CSV.slice(0, -4))],
    ["short row with matching byte count", () => csv(HEADER + "\r\n1,broken\r\n")],
    ["unquoted extra column", () => csv(CSV.replace("Wind", "Wind, East"))],
    ["duplicate evaluation", () => csv(CSV + CSV.slice(HEADER.length + 2))],
    ["missing id", () => csv(CSV.replace("1,Wind", ",Wind"))],
    ["invalid id", () => csv(CSV.replace("1,Wind", "0,Wind"))],
    ["probability shifted by two places with matching length", () =>
      csv(CSV.replace(",65,", ",2750,"), 200, "text/csv", false, String(CSV.replace(",65,", ",27.5,").length))],
    ["negative quoted probability", () => csv(CSV.replace(",65,", ',"-0.1",'))],
    ["invalid probability notation", () => csv(CSV.replace(",65,", ",0x18,"))],
    ["over-range probability", () => csv(CSV.replace(",65,", ",100.01,"))],
    ["NaN ESG score", () => csv(CSV.replace(",76,", ",NaN,"))],
    ["negative environment score", () => csv(CSV.replace(",80,", ",-1,"))],
    ["social score text", () => csv(CSV.replace(",74,", ",N/A,"))],
    ["nonfinite economic score", () => csv(CSV.replace(",72,", ",1e999,"))],
    ["malformed numeric CO2", () => csv(CSV.replace(",120,", ',"1""2",'))],
    ["infinite budget", () => csv(CSV.replace(",100000,", ",Infinity,"))],
    ["non-numeric social impact", () => csv(CSV.replace(",7,", ',"7\n",'))],
    ["fractional months", () => csv(CSV.replace(",24,", ",4.5,"))],
    ["repeated header", () => csv(CSV + HEADER + "\r\n")],
    ["open quote", () => csv(CSV.replace("Wind", '"Wind'))],
    ["unescaped quote", () => csv(CSV.replace("Wind", 'Win"d'))],
    ["garbage after quote", () => csv(CSV.replace("Wind", '"Wind"x'))],
    ["invalid UTF-8", () => {
      const bad = new TextEncoder().encode(CSV);
      bad[CSV.indexOf("Wind")] = 0xff;
      return new Response(bad, { headers: csv().headers });
    }],
  ] as const)("blocks an invalid export (%s) and accepts a fresh empty report", async (_, invalid) => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const response = vi.fn().mockImplementationOnce(invalid).mockImplementation(() => csv("\uFEFF" + HEADER + "\n"));
    routeFetch([
      ["GET", /^\/api\/v1\/history\?/, () => jsonResponse(EMPTY)],
      ["GET", EXPORT, response],
    ]);
    renderWithQuery(<MemoryRouter><HistoryPage /></MemoryRouter>);
    const button = screen.getByRole("button", { name: /Export CSV/ });
    await userEvent.click(button);
    await waitFor(() => expect(screen.queryByRole("alert") || click.mock.calls.length).toBeTruthy());
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(/incomplete|invalid/i);
    await userEvent.click(button);
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:csv");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each(["cancel", "switch account"])("releases the button on %s and ignores a late file", async action => {
    const body = deferred<Blob>();
    const slow = csv();
    const read = vi.spyOn(slow, "blob").mockReturnValue(body.promise);
    const fresh = CSV.replace("Wind", "Fresh");
    const exports = vi.fn().mockImplementationOnce(() => slow).mockImplementation(() => csv(fresh));
    const stub = routeFetch([
      ["GET", /^\/api\/v1\/history\?/, () => jsonResponse(EMPTY)],
      ["GET", EXPORT, exports],
    ]);
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    renderWithQuery(<MemoryRouter><HistoryPage /></MemoryRouter>);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Export CSV (all)" }));
    await waitFor(() => expect(read).toHaveBeenCalledOnce());
    if (action === "cancel") {
      await user.click(screen.getByRole("button", { name: "Cancel export" }));
      expect(screen.getByText("Export cancelled.")).toBeVisible();
    } else {
      await act(async () => {
        await useAuth.getState().logout();
        seedSession(SPECIALIST_B, "tok-b");
      });
    }
    const first = stub.mock.calls.find(([url]) => url === EXPORT)!;
    expect((first[1] as RequestInit).signal?.aborted).toBe(true);
    await user.click(screen.getByRole("button", { name: "Export CSV (all)" }));
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    const requests = callsOf(stub).filter(c => c.url === EXPORT);
    expect(requests.map(c => c.headers.Authorization)).toEqual([
      "Bearer tok-a", action === "cancel" ? "Bearer tok-a" : "Bearer tok-b",
    ]);
    await act(async () => {
      body.resolve(await csv().blob());
      await body.promise;
    });
    expect(URL.createObjectURL).toHaveBeenCalledOnce();
    expect(await (vi.mocked(URL.createObjectURL).mock.calls[0][0] as Blob).text()).toBe(fresh);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Export cancelled.")).toBeNull();
  });

  it("starts just one export while the download is pending", async () => {
    const pending = deferred<Response>();
    const exportRequest = vi.fn(() => pending.promise);
    routeFetch([
      ["GET", /^\/api\/v1\/history\?/, () => jsonResponse(EMPTY)],
      ["GET", EXPORT, exportRequest],
    ]);
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    renderWithQuery(<MemoryRouter><HistoryPage /></MemoryRouter>);
    const button = screen.getByRole("button", { name: /Export CSV/ });
    await userEvent.dblClick(button);
    expect(exportRequest).toHaveBeenCalledOnce();
    expect(button).toBeDisabled();
    await act(async () => { pending.resolve(csv()); });
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    expect(button).toBeEnabled();
  });

  it("does not download A's file when the response is in but its body finishes after A signed out", async () => {
    // fetch resolved inside A's session; only reading the body outlives it --
    // the case an abort cannot stop and a check after fetch does not see.
    const file = deferred<Blob>();
    const response = csv();
    const read = vi.spyOn(response, "blob").mockReturnValue(file.promise);
    routeFetch([
      ["GET", /^\/api\/v1\/history\?/, () => jsonResponse(EMPTY)],
      ["GET", EXPORT, () => response],
    ]);
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    renderWithQuery(<MemoryRouter><HistoryPage /></MemoryRouter>);
    await userEvent.click(screen.getByRole("button", { name: /Export CSV/ }));
    await waitFor(() => expect(read).toHaveBeenCalledOnce());

    await act(async () => { await useAuth.getState().logout(); });
    await act(async () => {
      file.resolve(await csv().blob());
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
  });

  it("releases the CSV link when the browser refuses the download and allows a manual retry", async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementationOnce(() => { throw new Error("private diagnostic"); })
      .mockImplementation(() => {});
    routeFetch([
      ["GET", /^\/api\/v1\/history\?/, () => jsonResponse(EMPTY)],
      ["GET", EXPORT, () => csv()],
    ]);
    renderWithQuery(<MemoryRouter><HistoryPage /></MemoryRouter>);
    const button = screen.getByRole("button", { name: /Export CSV/ });
    await userEvent.click(button);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not download CSV");
    expect(alert).not.toHaveTextContent("private diagnostic");
    expect(document.querySelector('a[download="sora_earth_projects.csv"]')).toBeNull();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:csv");
    expect(button).toBeEnabled();

    await userEvent.click(button);
    await waitFor(() => expect(click).toHaveBeenCalledTimes(2));
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("aborts the CSV request on navigation and ignores a late response", async () => {
    const pending = deferred<Response>();
    const stub = routeFetch([
      ["GET", /^\/api\/v1\/history\?/, () => jsonResponse(EMPTY)],
      ["GET", EXPORT, () => pending.promise],
    ]);
    const { unmount } = renderWithQuery(<MemoryRouter><HistoryPage /></MemoryRouter>);
    await userEvent.click(screen.getByRole("button", { name: /Export CSV/ }));
    const signal = (stub.mock.calls.find(([u]) => String(u) === EXPORT)![1] as RequestInit).signal;
    expect(signal?.aborted).toBe(false);
    unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () => { pending.resolve(csv()); await pending.promise; });
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("says a 403 is the role, and downloads nothing", async () => {
    routeFetch([
      ["GET", /^\/api\/v1\/history\?/, () => jsonResponse(EMPTY)],
      ["GET", EXPORT, () => new Response("{}", { status: 403 })],
    ]);
    const { container } = renderWithQuery(<MemoryRouter><HistoryPage /></MemoryRouter>);
    await userEvent.click(screen.getByRole("button", { name: /Export CSV/ }));
    await waitFor(() => expect(container.querySelector(".hist-error")?.textContent).toContain("not available for your role"));
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });
});
