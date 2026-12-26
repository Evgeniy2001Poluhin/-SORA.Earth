import { apiStream, hasDownloadHeaders, IncompleteResponseError, postCalculation } from "../client";
import { session } from "@/lib/session";
import type { ExplainLocalRequest, ExplainLocalResponse } from "../types";
import { isMock } from "../mock";
const delay=<T,>(v:T,ms=300)=>new Promise<T>(r=>setTimeout(()=>r(v),ms));
const mockLocal=(b:ExplainLocalRequest):ExplainLocalResponse=>({
  prediction:0.723,base_value:0.5,
  top_contributions:[
    {feature:"co2_reduction",value:b.co2_reduction,shap_value:0.084},
    {feature:"budget",value:b.budget,shap_value:0.114},
    {feature:"social_impact",value:b.social_impact,shap_value:0.048},
    {feature:"duration_months",value:b.duration_months,shap_value:-0.023}],
});
const probability = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;

async function local(inputs: ExplainLocalRequest, signal?: AbortSignal): Promise<ExplainLocalResponse> {
  const data = isMock ? await delay(mockLocal(inputs))
    : await postCalculation<ExplainLocalResponse & { prediction_proba?: number }>("/explain/local", inputs, signal);
  const rows = data?.top_contributions;
  if (!probability(data?.prediction) || !probability(data.base_value)
    || ("prediction_proba" in data && data.prediction_proba !== data.prediction)
    || !Array.isArray(rows) || !rows.length
    || rows.some(c => typeof c?.feature !== "string" || !c.feature.trim()
      || (c.shap_value != null && !Number.isFinite(c.shap_value)))
    || new Set(rows.map(c => c.feature)).size !== rows.length) {
    throw new IncompleteResponseError("Invalid local explanation");
  }
  return data;
}

// Catch truncated PNGs even when a proxy returned 200 with an image MIME type.
// The browser still decodes the image and can report corrupt pixel data.
const pngHeader = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82];
const pngEnd = [0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130];

async function fetchWaterfallBlob(b: ExplainLocalRequest, signal?: AbortSignal): Promise<Blob> {
  if(isMock){const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="600" height="200"><rect width="600" height="200" fill="#F4ECDA"/><text x="20" y="30" font-family="sans-serif" fill="#28200E">SHAP Waterfall (mock)</text></svg>`;return new Blob([svg],{type:"image/svg+xml"});}
  // With the session's Bearer: a signed-in waterfall is drawn privately on the
  // server, outside the shared PNG cache an anonymous one goes through.
  const { res, epoch } = await apiStream("/predict/explain/waterfall", {
    method: "POST", cache: "no-store", body: JSON.stringify(b), signal,
  });
  if (!hasDownloadHeaders(res, "image/png")) {
    void res.body?.cancel().catch(() => undefined);
    throw new IncompleteResponseError("Expected a complete PNG");
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  session.assertCurrent(epoch);
  if (!pngHeader.every((n, i) => bytes[i] === n)
    || !pngEnd.every((n, i) => bytes[bytes.length - pngEnd.length + i] === n)) {
    throw new IncompleteResponseError("Incomplete waterfall image");
  }
  return new Blob([bytes], { type: "image/png" });
}
export const explainApi={
  local,
  waterfallBlob:fetchWaterfallBlob,
  globalUrl:(top_n=11,nsamples=100)=>`/api/v1/explain/global?top_n=${top_n}&nsamples=${nsamples}`,
};
