import { onlineManager, QueryClient } from "@tanstack/react-query";
import { ApiError, IncompleteResponseError, ReadTimeoutError } from "@/api/client";
import { isSessionEnded } from "@/lib/session";

/**
 * A 401 or 403 does not change on retry, so the sign-in message should appear
 * immediately rather than after three attempts and 7 seconds of loading skeleton.
 *
 * A 429 is an explicit rate limit. Do not retry on the default backoff schedule.
 * Nor is a request retried that was cancelled, or that answered after its
 * session ended: retrying it would send the previous account's request again
 * under the next account's session.
 */
export function shouldRetry(failureCount: number, error: unknown): boolean {
  if (error instanceof ApiError && (error.status === 401 || error.status === 403 || error.status === 429)) {
    return false;
  }
  if (isSessionEnded(error) || error instanceof IncompleteResponseError || error instanceof ReadTimeoutError) return false;
  return failureCount < 3;
}

export class OfflineSaveError extends Error {
  constructor() {
    super("Save was not sent because the browser was offline. Reconnect and save again.");
  }
}

export class OfflineCalculationError extends Error {
  constructor() {
    super("Calculation was not sent because the browser was offline. Reconnect and calculate again.");
  }
}

// retry: false alone still queues the first attempt while offline. Refuse
// that click before sending anything. If connectivity drops after this
// check, attempt once immediately and apply the normal acknowledgement rules.
function immediateOptions(OfflineError: new () => Error) {
  return {
    networkMode: "always",
    retry: false,
    gcTime: 0,
    onMutate() {
      if (!onlineManager.isOnline()) throw new OfflineError();
    },
  } as const;
}

export const immediateSaveOptions = immediateOptions(OfflineSaveError);
export const immediateCalculationOptions = immediateOptions(OfflineCalculationError);

export function createAppQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30000,
        refetchOnWindowFocus: false,
        retry: shouldRetry,
      },
      // A mutation is a write or a computation the user asked for once. A save
      // retried after a dropped connection could save twice.
      mutations: { retry: false },
    },
  });
}
