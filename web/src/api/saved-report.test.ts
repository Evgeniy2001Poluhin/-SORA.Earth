import { describe, it, expect, vi } from "vitest";
import { reportApi } from "./endpoints/report";
import { auth } from "./client";
import { session } from "@/lib/session";

const COMPLETE = "%PDF-1.4\nsaved\nstartxref\n9\n%%EOF\n";

// The saved report endpoint always uses the real authenticated transport.
describe("saved PDF transport", () => {
  it("uses saved ID with Bearer instead of project inputs", async () => {
    auth.set("saved-pdf-token");
    const fetch = vi.fn(async () => new Response(COMPLETE, {status:200, headers:{"Content-Type":"application/pdf"}}));
    vi.stubGlobal("fetch", fetch);
    const blob = await reportApi.savedPdf(42);
    expect(await blob.text()).toContain("saved");
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("/history/42/report.pdf");
    expect(init.method).toBe("GET");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer saved-pdf-token");
    expect(init.body).toBeUndefined();
  });
  it("rejects a PDF body that completes after account transition", async () => {
    let resolve!: (b: Blob) => void;
    const body = new Promise<Blob>(r => {resolve=r;});
    const response = new Response(null, { headers: { "Content-Type": "application/pdf" } });
    const reading = vi.spyOn(response, "blob").mockReturnValue(body);
    vi.stubGlobal("fetch", vi.fn(async () => response));
    const pending = reportApi.savedPdf(42);
    const assertion = expect(pending).rejects.toThrow("session changed");
    await vi.waitFor(() => expect(reading).toHaveBeenCalled());
    session.advance(); resolve(new Blob(["previous user's PDF"]));
    await assertion;
  });
  it("rejects invalid IDs without a network request", async () => {
    const fetch=vi.fn(); vi.stubGlobal("fetch",fetch);
    await expect(reportApi.savedPdf(-1)).rejects.toThrow("Invalid evaluation ID");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("saved PDF content guard", () => {
  it.each(["", "<html>Sign in</html>", '{"detail":"not a report"}', "plain text"])('rejects a successful non-PDF response: %s', async body => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, {status:200, headers:{"content-type":"application/pdf"}})));
    await expect(reportApi.savedPdf(42)).rejects.toThrow(/PDF/i);
  });
  it.each([
    ["HTTP 206", 206, COMPLETE, {}],
    ["range in a 200 response", 200, COMPLETE, { "Content-Range": "bytes 0-35/512" }],
    ["cut-off file", 200, "%PDF-1.4\nsaved\nstartxref\n9", {}],
    ["embedded end marker", 200, COMPLETE + "interrupted second section", {}],
    ["missing cross-reference trailer", 200, "%PDF-1.4\n%%EOF\n", {}],
  ] as const)("refuses an incomplete saved PDF: %s", async (_, status, body, extra) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, {
      status, headers: { "Content-Type": "application/pdf", ...extra },
    })));
    await expect(reportApi.savedPdf(42)).rejects.toThrow(/PDF/i);
  });

  it.each([null, "text/html", "application/pdfx", "application/pdf, text/plain",
    "application/pdf; version=1.4, text/html"])(
    "refuses an ambiguous PDF type before reading any bytes (%s)", async type => {
      const response = new Response(COMPLETE);
      if (type === null) response.headers.delete("Content-Type");
      else response.headers.set("Content-Type", type);
      const read = vi.spyOn(response, "blob");
      vi.stubGlobal("fetch", vi.fn(async () => response));
      await expect(reportApi.savedPdf(42)).rejects.toThrow(/PDF/i);
      expect(read).not.toHaveBeenCalled();
      expect(response.bodyUsed).toBe(true);
    },
  );

  it("accepts a PDF type with mixed case and parameters", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(COMPLETE, {
      headers: { "Content-Type": "Application/PDF ; version=1.4" },
    })));
    expect(await (await reportApi.savedPdf(42)).text()).toBe(COMPLETE);
  });

  it.each([
    [206, "application/pdf", false], [200, "text/plain", false], [200, "application/pdf", true],
  ] as const)("requires a complete comparison even after revision confirmation (%i %s)", async (status, type, valid) => {
    const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const revision = new Headers(init?.headers).get("X-Sora-Comparison-Revision");
      expect(revision).toMatch(/^[a-f0-9]{64}$/);
      return new Response(COMPLETE, {
        status, headers: { "Content-Type": type, "X-Sora-Comparison-Revision": revision! },
      });
    });
    vi.stubGlobal("fetch", fetch);
    const result = reportApi.comparisonPdf(8, 7, "Checked", new AbortController().signal);
    if (!valid) await expect(result).rejects.toThrow(/PDF/i);
    else expect(await (await result).text()).toBe(COMPLETE);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("passes a valid signature and caller cancellation signal", async () => {
    const controller=new AbortController();const fetch=vi.fn(async()=>new Response(COMPLETE.replaceAll("\n", "\r\n"),{headers:{"content-type":"application/pdf"}}));
    vi.stubGlobal("fetch",fetch);
    // The second parameter is added with the lifecycle fix; using spread keeps
    // this pre-fix regression executable against the old one-argument API.
    const download=reportApi.savedPdf as (id:number,opts?:{signal?:AbortSignal})=>Promise<Blob>;
    await expect(download(42,{signal:controller.signal})).resolves.toBeTruthy();
    const init=(fetch.mock.calls[0] as unknown as [RequestInfo,RequestInit])[1];
    controller.abort();expect(init.signal?.aborted).toBe(true);
  });
});
