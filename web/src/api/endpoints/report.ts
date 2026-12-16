import { apiBlob, type ApiInit } from "../client";
import { session } from "@/lib/session";
import { isMock } from "../mock";
import type { EvaluateProjectRequest } from "../types";

/** POST /api/v1/report/pdf renders a scored project. */
export type ReportRequest = EvaluateProjectRequest;
/** Reject successful HTML/JSON/empty replies; this is a signature check, not
 * a full PDF integrity or authenticity check. Recheck session after reading. */
async function pdfBlob(path: string, init: ApiInit): Promise<Blob> {
  const epoch = session.epoch();
  const blob = await apiBlob(path, init);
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

export const reportApi={
  savedPdf: (id: number, opts: { signal?: AbortSignal } = {}) => storedPdf(id, "report.pdf", opts.signal),
  comparisonPdf: (id: number, opts: { signal?: AbortSignal } = {}) => storedPdf(id, "comparison.pdf", opts.signal),
  pdf:async(body:ReportRequest):Promise<Blob>=>{
    if(isMock){const txt=`SORA.earth ESG Report (mock)\nProject: ${body.project_name||"-"}\nScore: 72.3 / 100\nGenerated: ${new Date().toISOString()}`;return new Blob([txt],{type:"application/pdf"});}
    // The shared transport: Bearer, session abort, typed errors. The route itself
    // has no optional_auth and no server-side no-store; this claims neither.
    return pdfBlob("/report/pdf",{method:"POST",body:JSON.stringify(body),cache:"no-store"});}
};
