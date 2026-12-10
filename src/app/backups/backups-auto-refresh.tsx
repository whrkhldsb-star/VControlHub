"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

const REFRESH_INTERVAL_MS = 5_000;

/**
 * Re-reads the page while a backup is queued or running.
 *
 * The page is rendered on the server once: a backup started from it stayed "running" in the list for
 * as long as the page was open, and the operator learned it had finished (or failed) only by reloading.
 * Nothing is fetched while the tab is hidden, and the timer goes away with the last active record.
 */
export function BackupsAutoRefresh({ active, intervalMs = REFRESH_INTERVAL_MS }: { active: boolean; intervalMs?: number }) {
	const router = useRouter();
	useEffect(() => {
		if (!active) return;
		const refresh = () => {
			if (document.visibilityState === "visible") router.refresh();
		};
		const timer = window.setInterval(refresh, intervalMs);
		// Coming back to the tab shows the present, not the state it was left in.
		document.addEventListener("visibilitychange", refresh);
		return () => {
			window.clearInterval(timer);
			document.removeEventListener("visibilitychange", refresh);
		};
	}, [active, intervalMs, router]);
	return null;
}
