import { useEffect, useState } from "react";
import { onlineManager, useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { healthApi } from "@/api/endpoints/health";
import { serviceSnapshotOf, type ServiceSnapshot } from "./serviceHealth";

/**
 * The one health query for the app. The header pill and the Evaluate hero both
 * read it through this object, so they share a cache entry and make one request
 * per refresh, not one per mounted consumer.
 */
export const SERVICE_HEALTH_QUERY = {
  queryKey: ["service-health"],
  queryFn: healthApi.get,
  retry: false,
  gcTime: 0,
  // Asked again every 60 s while the page is visible, so an open tab does not
  // keep showing an answer from long ago.
  refetchInterval: 60_000,
  refetchIntervalInBackground: false,
};

/**
 * A disconnect invalidates only this live probe. Reset cancels the previous
 * request, even if its response arrives late, and queues one read on reconnect.
 * The header and Evaluate share a key, so leave an already paused read alone.
 */
export function useProbeConnection(queryKey: QueryKey) {
  const client = useQueryClient();
  const [online, setOnline] = useState(() => onlineManager.isOnline());
  useEffect(() => {
    function update(connected: boolean) {
      if (!connected && client.getQueryState(queryKey)?.fetchStatus !== "paused") {
        void client.resetQueries({ queryKey, exact: true });
      }
      setOnline(connected);
    }
    update(onlineManager.isOnline());
    return onlineManager.subscribe(update);
  }, [client, queryKey]);
  return online;
}

/** The service's status and models, read from the shared health query. */
export function useServiceSnapshot(): ServiceSnapshot {
  const query = useQuery(SERVICE_HEALTH_QUERY);
  const online = useProbeConnection(SERVICE_HEALTH_QUERY.queryKey);
  return serviceSnapshotOf({ data: query.data, isError: !online || query.isPaused || query.isError });
}
