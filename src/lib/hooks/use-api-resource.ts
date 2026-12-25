"use client";

/**
 * useApiResource — a read that belongs to a key: what was loaded for another key is never shown as this one's.
 *
 *   const { data, error, loading, reload } = useApiResource({
 *     key: open ? `${nodeId}:${path}:${page}` : null,
 *     fetcher: (signal) => api.get<Page>(`/api/files/list?${params}`, { signal }),
 *     keepPreviousData: true,
 *   });
 *
 * - `key` names what is loaded. A change aborts the request in flight and asks again; `null` stays idle, and a
 *   key that comes back after it (a dialog opened again) is asked again while its last answer stays on screen.
 *   The fetcher is read when a request starts, so it needs no memoizing: everything it depends on goes into the key.
 * - `initialData` is the answer to the first key (the server rendered it): nothing is asked until the key changes
 *   or `reload()` is called.
 * - `keepPreviousData` keeps the last answer on screen while another key loads (pages, filters). Without it a new
 *   key starts empty, as a different item should.
 * - `debounceMs` waits for the key to settle (a search typed letter by letter); `reload()` never waits.
 * - Only the newest request lands: a superseded one is aborted and ignored even when it answers anyway.
 *
 * Interval polling stays with `useResourcePolling` (@/lib/http/use-resource-polling); this hook loads on demand.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";

export type ApiResourceOptions<T> = {
  key: string | null;
  fetcher: (signal: AbortSignal) => Promise<T>;
  initialData?: T;
  keepPreviousData?: boolean;
  debounceMs?: number;
  /** The error text when a failure carries no message of its own (default: the generic "request failed"). */
  errorFallback?: string;
  /** Called with each answer that lands, e.g. to seed a form from it. */
  onSuccess?: (data: T) => void;
  onError?: (error: unknown) => void;
};

export type ApiResource<T> = {
  data: T | null;
  /** Why the latest request for this key failed; cleared while it is asked again. */
  error: string | null;
  /** The key has no answer yet: waiting out the debounce, in flight, or asked again by `reload()`. */
  loading: boolean;
  /** Asks again now; resolves once that answer (or a newer one) has landed. */
  reload: () => Promise<void>;
  /** Replaces the current key's data locally (an optimistic update, or forgetting it after a failure). */
  setData: (next: T | null | ((current: T | null) => T | null)) => void;
};

type Answer = { key: string; round: number; epoch: number; error: string | null };
type Stored<T> = { key: string | null; data: T | null };
type Waiter = { round: number; resolve: () => void };

export function useApiResource<T>(options: ApiResourceOptions<T>): ApiResource<T> {
  const { key, initialData, keepPreviousData = false } = options;
  const { t } = useI18n();
  const seeded = initialData !== undefined && key !== null;
  const [round, setRound] = useState(0);
  // A returning key needs a fresh answer even if the intervening request never settled.
  const [stretch, setStretch] = useState({ key, epoch: 0 });
  let { epoch } = stretch;
  if (key !== stretch.key) {
    epoch += 1;
    setStretch({ key, epoch });
  }
  const [answer, setAnswer] = useState<Answer | null>(() => (seeded ? { key, round: 0, epoch: 0, error: null } : null));
  const [stored, setStored] = useState<Stored<T>>(() => ({ key: seeded ? key : null, data: seeded ? initialData : null }));
  const answered = useRef<{ key: string; round: number; epoch: number } | null>(seeded ? { key, round: 0, epoch: 0 } : null);
  const rounds = useRef(0);
  const waiters = useRef<Waiter[]>([]);
  const lastKey = useRef<string | null | undefined>(undefined);
  const latest = useRef({ options, t });
  useEffect(() => {
    latest.current = { options, t };
  });

  const release = useCallback((settledRound: number) => {
    const ready = waiters.current.filter((waiter) => waiter.round <= settledRound);
    waiters.current = waiters.current.filter((waiter) => waiter.round > settledRound);
    for (const waiter of ready) waiter.resolve();
  }, []);

  useEffect(() => {
    const keyChanged = lastKey.current !== undefined && lastKey.current !== key;
    lastKey.current = key;
    if (key === null) {
      release(Number.POSITIVE_INFINITY);
      return;
    }
    const { current: last } = answered;
    if (last?.key === key && last.round === round && last.epoch === epoch) return;
    const controller = new AbortController();
    const land = (error: string | null) => {
      answered.current = { key, round, epoch };
      setAnswer({ key, round, epoch, error });
      release(round);
    };
    const start = () => {
      let request: Promise<T>;
      try {
        request = latest.current.options.fetcher(controller.signal);
      } catch (cause) {
        request = Promise.reject(cause);
      }
      request.then(
        (data) => {
          if (controller.signal.aborted) return;
          setStored({ key, data });
          land(null);
          latest.current.options.onSuccess?.(data);
        },
        (cause: unknown) => {
          if (controller.signal.aborted) return;
          const { options: current, t: translate } = latest.current;
          land(getErrorMessage(cause, current.errorFallback ?? translate("common.requestFailed")));
          current.onError?.(cause);
        },
      );
    };
    const delay = keyChanged ? latest.current.options.debounceMs ?? 0 : 0;
    const timer = delay > 0 ? setTimeout(start, delay) : undefined;
    if (timer === undefined) start();
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [key, round, epoch, release]);

  // Whoever still awaits a reload is not left hanging by an unmount.
  useEffect(() => () => release(Number.POSITIVE_INFINITY), [release]);

  const reload = useCallback(() => new Promise<void>((resolve) => {
    rounds.current += 1;
    waiters.current.push({ round: rounds.current, resolve });
    setRound(rounds.current);
  }), []);

  const setData = useCallback((next: T | null | ((current: T | null) => T | null)) => {
    const current = latest.current.options.key;
    setStored((previous) => ({
      key: current,
      data: typeof next === "function"
        ? (next as (value: T | null) => T | null)(previous.key === current ? previous.data : null)
        : next,
    }));
  }, []);

  const isAnswered = key !== null && answer !== null && answer.key === key && answer.round === round && answer.epoch === epoch;
  return {
    data: stored.key === key || keepPreviousData ? stored.data : null,
    error: isAnswered ? answer.error : null,
    loading: key !== null && !isAnswered,
    reload,
    setData,
  };
}
