"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { NetworkError } from "@/lib/http/api-client-error";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";

export type ResourcePollingState<T> = {
  /** Latest successfully-fetched data, kept while another key loads; null before the first success. */
  data: T | null;
  /** True only during the very first load (no data yet). */
  loading: boolean;
  /** True while a refresh is in flight after data already exists. */
  refreshing: boolean;
  /** Error message from the most recent failed fetch, kept until one succeeds; null otherwise. */
  error: string | null;
  /** When the data on screen arrived: the mount for `initialData`; null before the first success. */
  updatedAt: number | null;
  /** When the next automatic request is due; null while one runs or none is scheduled. */
  nextAttemptAt: number | null;
  /** Imperatively trigger a fetch now (e.g. a manual "refresh" button). */
  refresh: () => Promise<void>;
  /** Replace the data locally without a fetch (optimistic updates). */
  setData: (next: T | null | ((current: T | null) => T | null)) => void;
};

export type UseResourcePollingOptions<T> = {
  /** What is polled. A new key aborts and supersedes the request in flight and asks at once; null stays idle. */
  key: string | null;
  /** Read when a request starts, so it needs no memoizing: everything it depends on goes into the key. */
  fetcher: (signal: AbortSignal) => Promise<T>;
  /** Seconds after a request settles. Zero means a read for each key and manual refresh only. */
  intervalSeconds: number;
  /** The answer to the first key, rendered by the server: its first request waits one interval. */
  initialData?: T;
  /** Disabled resources are idle, but can still be refreshed manually. */
  enabled?: boolean;
  /** Read once for a key even when polling is disabled. */
  initialFetchWhenDisabled?: boolean;
  /** Pause timers in hidden tabs and refresh on return. Defaults to true. */
  pauseWhenHidden?: boolean;
  /** Double the delay on consecutive failures up to this limit. Defaults to a fixed interval. */
  maxBackoffSeconds?: number;
  /** A request still unanswered after this many milliseconds fails: a hung connection cannot stop the polling. */
  timeoutMs?: number;
  /** The error text when a failure carries no message of its own (default: the generic "request failed"). */
  errorFallback?: string;
  /** Only results belonging to the current key reach these callbacks. */
  onSuccess?: (data: T) => void;
  onError?: (error: unknown) => void;
};

type Poller = {
  refresh: () => Promise<void>;
  schedule: () => void;
};

export class ResourceTimeoutError extends NetworkError {}

/** A transport that ignores cancellation must not hold a timer or the caller's refresh open. */
function withTimeout<T>(fetcher: (signal: AbortSignal) => Promise<T>, signal: AbortSignal, ms: number | undefined, message: string) {
  if (!ms) return fetcher(signal);
  const controller = new AbortController();
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => abort(new ResourceTimeoutError(message)), ms);
    const forward = () => abort(signal.reason);
    function cleanup() {
      clearTimeout(timer);
      signal.removeEventListener("abort", forward);
    }
    function abort(reason: unknown) {
      cleanup();
      controller.abort(reason);
      reject(reason);
    }
    signal.addEventListener("abort", forward, { once: true });
    try {
      fetcher(controller.signal).then(resolve, reject).finally(cleanup);
    } catch (cause) {
      cleanup();
      reject(cause);
    }
  });
}

export function useResourcePolling<T>(options: UseResourcePollingOptions<T>): ResourcePollingState<T> {
  const {
    key, enabled = true, initialFetchWhenDisabled = false,
    intervalSeconds, pauseWhenHidden = true, maxBackoffSeconds,
  } = options;
  const { t } = useI18n();
  const seededData = options.initialData;
  const [data, setData] = useState<T | null>(seededData ?? null);
  const [fetching, setFetching] = useState(key !== null && seededData === undefined && (enabled || initialFetchWhenDisabled));
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(() => (seededData === undefined ? null : Date.now()));
  const [nextAttemptAt, setNextAttemptAt] = useState<number | null>(null);
  const poller = useRef<Poller | null>(null);
  const previous = useRef({ enabled, key });
  // The key `initialData` answers, until another key is asked for.
  const seeded = useRef(seededData === undefined ? undefined : key);
  const latest = useRef({ options, t });
  useEffect(() => {
    latest.current = { options, t };
  });

  const refresh = useCallback(async () => {
    await poller.current?.refresh();
  }, []);

  useEffect(() => {
    // Each key owns its queue, timer and signal. An obsolete fetcher may
    // ignore abort or never settle, so it cannot hold up the next key.
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    let queued = false;
    let failures = 0;
    let settledAt = Date.now();

    function schedule() {
      clearTimeout(timer);
      const { intervalSeconds: interval, pauseWhenHidden: pause = true, maxBackoffSeconds: cap } = latest.current.options;
      const idle = signal.aborted || running || key === null || !enabled || interval <= 0
        || (pause && document.visibilityState === "hidden");
      if (idle) {
        if (!signal.aborted && !running) setNextAttemptAt(null);
        return;
      }
      const due = settledAt + Math.min(interval * 2 ** failures, Math.max(interval, cap ?? interval)) * 1000;
      if (due <= Date.now()) {
        void run();
        return;
      }
      setNextAttemptAt(due);
      timer = setTimeout(() => { void run(); }, due - Date.now());
    }

    async function run() {
      if (signal.aborted || key === null) return;
      if (running) {
        queued = true;
        return;
      }
      clearTimeout(timer);
      running = true;
      setFetching(true);
      setNextAttemptAt(null);
      do {
        queued = false;
        const { options: current, t: translate } = latest.current;
        try {
          const next = await withTimeout(current.fetcher, signal, current.timeoutMs, translate("commonError.timeout"));
          if (signal.aborted) return;
          if (queued) continue;
          failures = 0;
          setData(next);
          setError(null);
          setUpdatedAt(Date.now());
          latest.current.options.onSuccess?.(next);
        } catch (cause) {
          if (signal.aborted) return;
          if (queued) continue;
          failures++;
          const { options: answered, t: words } = latest.current;
          setError(getErrorMessage(cause, answered.errorFallback ?? words("common.requestFailed")));
          answered.onError?.(cause);
        }
      } while (queued && !signal.aborted);
      if (signal.aborted) return;
      running = false;
      settledAt = Date.now();
      setFetching(false);
      schedule();
    }

    poller.current = { refresh: run, schedule };
    const last = previous.current;
    previous.current = { enabled, key };
    if (seeded.current !== key) seeded.current = undefined;
    const read = key !== null && seeded.current === undefined
      && (enabled || (initialFetchWhenDisabled && (!last.enabled || last.key !== key)));
    if (read) void run();
    else {
      setFetching(false);
      schedule();
    }
    return () => {
      poller.current = null;
      controller.abort();
      clearTimeout(timer);
    };
  }, [enabled, key, initialFetchWhenDisabled]);

  // A new cadence moves the timer without starting a second read: a request already due runs now.
  useEffect(() => {
    poller.current?.schedule();
    if (!enabled || !pauseWhenHidden || intervalSeconds <= 0) return;
    const onVisibility = () => {
      if (document.visibilityState === "hidden") poller.current?.schedule();
      else void refresh();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [enabled, intervalSeconds, maxBackoffSeconds, pauseWhenHidden, refresh]);

  return {
    data, loading: fetching && data === null, refreshing: fetching && data !== null,
    error, updatedAt, nextAttemptAt, refresh, setData,
  };
}
