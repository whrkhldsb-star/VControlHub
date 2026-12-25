"use client";

import { useRouter } from "next/navigation";
import { useVisibilityInterval } from "@/lib/hooks/use-visibility-interval";

const REFRESH_INTERVAL_MS = 5_000;

/**
 * Re-reads the page while a backup is queued or running.
 *
 * The page is rendered on the server once: a backup started from it stayed "running" in the list for
 * as long as the page was open, and the operator learned it had finished (or failed) only by reloading.
 * Nothing is fetched while the tab is hidden, coming back to the tab shows the present rather than the
 * state it was left in, and the timer goes away with the last active record.
 */
export function BackupsAutoRefresh({ active, intervalMs = REFRESH_INTERVAL_MS }: { active: boolean; intervalMs?: number }) {
  const router = useRouter();
  useVisibilityInterval(() => router.refresh(), active ? intervalMs : null);
  return null;
}
