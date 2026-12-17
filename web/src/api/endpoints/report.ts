import { apiStream, type ApiInit } from "../client";
import { session } from "@/lib/session";
import { isMock } from "../mock";
import type { EvaluateProjectRequest } from "../types";

/** POST /api/v1/report/pdf renders a scored project. */
export type ReportRequest = EvaluateProjectRequest;
/** Reject successful HTML/JSON/empty replies; this is a signature check, not
 * a full PDF integrity or authenticity check. Recheck session after reading. */
async function pdfBlob(path: string, init: ApiInit, revision?: string): Promise<Blob> {
  const { res, epoch } = await apiStream(path, init);
  if (revision && res.headers.get(REVISION) !== revision) {
    // An older server may ignore the condition and return a different note.
    void res.body?.cancel().catch(() => undefined);
    throw new UnconfirmedComparison();
  }
  const blob = await res.blob();
  session.assertCurrent(epoch);
  const signature = await blob.slice(0, 5).text();
  session.assertCurrent(epoch);
  if (init.signal?.aborted) throw new DOMException("Report request cancelled", "AbortError");
  if (signature !== "%PDF-") throw new Error("The server did not return a PDF report");
  return blob;
}
async function storedPdf(id: number, filename: string, signal?: AbortSignal): Promise<Blob> {
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("Invalid evaluation ID");
  return pdfBlob("/history/" + id + "/" + filename, { method: "GET", cache: "no-store", signal });
}

const REVISION = "X-Sora-Comparison-Revision";
export class UnconfirmedComparison extends Error {}

async function comparisonPdf(id: number, originalId: number, note: string | null, signal: AbortSignal) {
  if (![id, originalId].every(value => Number.isSafeInteger(value) && value > 0)) {
    throw new Error("Invalid evaluation ID");
  }
  const epoch = session.epoch();
  const data = new TextEncoder().encode([originalId, id, note ?? ""].join(":"));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  session.assertCurrent(epoch);
  if (signal.aborted) throw new DOMException("Report request cancelled", "AbortError");
  const revision = Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
  return pdfBlob("/history/" + id + "/comparison.pdf", {
    method: "GET", signal, cache: "no-store", headers: { [REVISION]: revision },
  }, revision);
}

export const reportApi={
  savedPdf: (id: number, opts: { signal?: AbortSignal } = {}) => storedPdf(id, "report.pdf", opts.signal),
  comparisonPdf,
  pdf:async(body:ReportRequest):Promise<Blob>=>{
    if(isMock){const txt=`SORA.earth ESG Report (mock)\nProject: ${body.project_name||"-"}\nScore: 72.3 / 100\nGenerated: ${new Date().toISOString()}`;return new Blob([txt],{type:"application/pdf"});}
    // The shared transport: Bearer, session abort, typed errors. The route itself
    // has no optional_auth and no server-side no-store; this claims neither.
    return pdfBlob("/report/pdf",{method:"POST",body:JSON.stringify(body),cache:"no-store"});}
};
