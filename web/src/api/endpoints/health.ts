import { apiStream, IncompleteResponseError } from "../client";
import { anySignal, session } from "@/lib/session";
import type { ServiceHealth } from "../types";
import { isMock } from "../mock";
const delay = <T,>(v:T,ms=200)=>new Promise<T>(r=>setTimeout(()=>r(v),ms));
// Honest about production: the RandomForest and XGBoost are loaded, and the
// neural network is not, because its weights are not shipped (see #320).
const M_SERVICE_HEALTH:ServiceHealth={status:"healthy",model_provenance:{source:"seed",model_version:"20260712_200332"},checks:{models:{status:"healthy",loaded:true,neural_network_loaded:false,xgboost_loaded:true}}};
/** Partial HTTP responses cannot confirm that any service is healthy. */
export async function readProbe<T>(res: Response): Promise<T> {
  if (res.status !== 200 || res.headers.has("Content-Range")) {
    void res.body?.cancel().catch(() => undefined);
    throw new IncompleteResponseError("Incomplete status response");
  }
  return res.json();
}

// End the entire read, including a stalled response body. React Query
// otherwise deduplicates all future polls behind the unresolved promise.
export async function boundedProbe<T>(parent: AbortSignal | undefined, read: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const signal = anySignal(parent, controller.signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error("Status check timed out");
      reject(error);
      controller.abort(error);
    }, 10_000);
  });
  try {
    return await Promise.race([read(signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export const healthApi = {
  async get({ signal }: { signal?: AbortSignal } = {}): Promise<ServiceHealth> {
    if (isMock) return delay(M_SERVICE_HEALTH);
    return boundedProbe(signal, async probeSignal => {
      const { res, epoch } = await apiStream("/health", { cache: "no-store", signal: probeSignal });
      const data = await readProbe<ServiceHealth>(res);
      session.assertCurrent(epoch);
      return data;
    });
  },
};
