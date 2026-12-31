"use client";

import { useEffect, useRef } from "react";
import { useResourcePolling, type UseResourcePollingOptions } from "@/lib/http/use-resource-polling";
import { useOperationTasksLiveSignal } from "@/lib/ws/ws-client-store";

/** Let each read land before reconciling a burst received in flight. Superseding a slow read
 * on every signal can indefinitely starve the list or interrupt a cursor chain. */
export function useLiveTaskPolling<T>({
  liveIntervalSeconds, coalesceMs, ...options
}: UseResourcePollingOptions<T> & { liveIntervalSeconds: number; coalesceMs: number }) {
  const read = useRef<(() => Promise<void>) | null>(null);
  const pending = useRef(false);
  const { connected } = useOperationTasksLiveSignal(() => {
    if (read.current) void read.current();
    else pending.current = true;
  }, coalesceMs);
  const resource = useResourcePolling({
    ...options, intervalSeconds: connected ? liveIntervalSeconds : options.intervalSeconds,
  });
  const { loading, refreshing, refresh } = resource;
  useEffect(() => {
    read.current = loading || refreshing ? null : refresh;
    if (pending.current && read.current) {
      pending.current = false;
      if (document.visibilityState !== "hidden") void read.current();
    }
  }, [loading, refreshing, refresh]);
  return { ...resource, connected };
}
