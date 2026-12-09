"use client";

import { useCallback, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";

import { useVisibilityInterval } from "@/lib/hooks/use-visibility-interval";
import { useOperationTasksLiveSignal } from "@/lib/ws/ws-client-store";

/** No more than one re-render of the page per this many milliseconds, however many signals arrive. */
const MIN_REFRESH_SPACING_MS = 1_500;
/** While something is in flight: a slow safety net behind the live signal, a faster poll without it. */
const POLL_WITH_SIGNAL_MS = 30_000;
const POLL_WITHOUT_SIGNAL_MS = 8_000;

/**
 * Keeps a server-rendered operations page (approvals, deployments) current without a manual reload.
 *
 * The page subscribes to the same payload-free "operation tasks changed" signal the task centre uses and re-renders
 * itself (`router.refresh()`), so an approved request moves to running and then to its result while it is being
 * watched. Polling is the fallback, and it is bounded: it runs only while `active` says something is still waiting
 * or executing, and stops with the tab hidden.
 *
 * `router.refresh()` re-renders server components in place: what a reviewer has typed into a comment box stays.
 */
export function OperationLiveRefresh({ active }: { active: boolean }) {
  const router = useRouter();
  const lastRefreshRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refresh = useCallback(() => {
    if (timerRef.current !== null) return;
    const wait = Math.max(0, MIN_REFRESH_SPACING_MS - (Date.now() - lastRefreshRef.current));
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      lastRefreshRef.current = Date.now();
      router.refresh();
    }, wait);
  }, [router]);

  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);

  const { connected } = useOperationTasksLiveSignal(refresh);
  useVisibilityInterval(refresh, active ? (connected ? POLL_WITH_SIGNAL_MS : POLL_WITHOUT_SIGNAL_MS) : null);

  return <span hidden data-operation-live-refresh={active ? "active" : "idle"} data-live={connected ? "signal" : "poll"} />;
}
