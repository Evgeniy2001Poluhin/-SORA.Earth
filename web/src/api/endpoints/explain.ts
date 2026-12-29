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

const chartType = "application/vnd.sora.waterfall+json";
const forestFeatures = [
  "budget", "co2_reduction", "social_impact", "duration_months", "budget_per_month",
  "co2_per_dollar", "efficiency_score", "year", "quarter",
];

export interface ForestData {
  model_identity: string;
  base_value: number;
  probability: number;
  features: { name: string; value: number; shap_value: number }[];
}

function verifiedForest(data: ForestData): ForestData {
  const rows = data?.features;
  if (!probability(data?.base_value) || !probability(data?.probability)
    || typeof data?.model_identity !== "string" || !data.model_identity.trim()
    || !Array.isArray(rows) || rows.length !== forestFeatures.length
    || rows.some(r => !forestFeatures.includes(r?.name) || !Number.isFinite(r?.value)
      || !Number.isFinite(r?.shap_value) || Math.abs(r.shap_value) > 1 + 1e-7)
    || new Set(rows.map(r => r.name)).size !== rows.length
    || Math.abs(rows.reduce((n, r) => n + r.shap_value, data.base_value) - data.probability) > 1e-7) {
    throw new IncompleteResponseError("Invalid forest explanation");
  }
  return data;
}

// One forest request per submission. Older servers return the original PNG.
async function waterfall(b: ExplainLocalRequest, signal?: AbortSignal, pngOnly = false): Promise<Blob | ForestData> {
  if(isMock){const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="600" height="200"><rect width="600" height="200" fill="#F4ECDA"/><text x="20" y="30" font-family="sans-serif" fill="#28200E">SHAP Waterfall (mock)</text></svg>`;return new Blob([svg],{type:"image/svg+xml"});}
  // With the session's Bearer: a signed-in waterfall is drawn privately on the
  // server, outside the shared PNG cache an anonymous one goes through.
  const { res, epoch } = await apiStream("/predict/explain/waterfall", {
    method: "POST", cache: "no-store", body: JSON.stringify(b), signal,
    headers: { Accept: pngOnly ? "image/png" : chartType },
  });
  if (!pngOnly && res.status === 200 && !res.headers.has("Content-Range")
    && res.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() === chartType) {
    const data = await res.json();
    session.assertCurrent(epoch);
    return verifiedForest(data);
  }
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
  waterfall,
  async waterfallBlob(inputs: ExplainLocalRequest, signal?: AbortSignal): Promise<Blob> {
    const png = await waterfall(inputs, signal, true);
    if (!(png instanceof Blob)) throw new IncompleteResponseError("Expected a complete PNG");
    return png;
  },
  globalUrl:(top_n=11,nsamples=100)=>`/api/v1/explain/global?top_n=${top_n}&nsamples=${nsamples}`,
};
