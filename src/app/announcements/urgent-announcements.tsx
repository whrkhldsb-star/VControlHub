"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { Notice } from "@/components/ui-primitives";
import { writeLocalStorageValue } from "@/lib/browser-storage";
import { useBrowserStorageSnapshot } from "@/lib/hooks/use-browser-storage-snapshot";
import { api } from "@/lib/http/api-client";
import { useResourcePolling } from "@/lib/http/use-resource-polling";
import { useI18n } from "@/lib/i18n/use-locale";

type UrgentItem = { id: string; title: string; expiresAt: string | null };
type UrgentFeed = { announcements: UrgentItem[]; now: number };

function loadUrgent(signal: AbortSignal) {
	return api.get<UrgentFeed>("/api/announcements?view=urgent", { signal });
}

function UrgentBanner({ item, now, userId }: { item: UrgentItem; now: number; userId: string }) {
	const { t } = useI18n();
	const storageKey = `vch:announcement:${userId}:${item.id}`;
	const dismissed = useBrowserStorageSnapshot(storageKey, storage => storage.getItem(storageKey) === "1", false);
	const [dismissedInTab, setDismissedInTab] = useState(false);
	const [expiredAt, setExpiredAt] = useState<string | null>(null);
	const remaining = item.expiresAt ? Date.parse(item.expiresAt) - now : Infinity;

	useEffect(() => {
		// Expiry follows the server clock even if the browser clock is wrong or polling stops.
		if (remaining <= 0 || remaining > 2_147_483_647) return;
		const timer = window.setTimeout(() => setExpiredAt(item.expiresAt), remaining);
		return () => window.clearTimeout(timer);
	}, [item.expiresAt, remaining]);

	if (dismissed || dismissedInTab || remaining <= 0 || (expiredAt && expiredAt === item.expiresAt)) return null;

	function dismiss() {
		if (!writeLocalStorageValue(storageKey, "1")) setDismissedInTab(true);
	}

	return (
		<Notice tone="danger" className="mx-4 mt-3 items-center sm:mx-6" onDismiss={dismiss}
			dismissLabel={t("announcementsPage.dismiss", { title: item.title })}>
			<strong>{t("announcementsPage.level.urgent")}</strong>{" "}
			<Link href={`/announcements?id=${encodeURIComponent(item.id)}`} className="break-words underline underline-offset-2">
				{item.title}
			</Link>
		</Notice>
	);
}

export function UrgentAnnouncements({ userId }: { userId: string }) {
	const path = usePathname();
	const previousPath = useRef(path);
	const { data, refresh } = useResourcePolling({ fetcher: loadUrgent, intervalSeconds: 30, maxBackoffSeconds: 120 });
	useEffect(() => {
		if (previousPath.current !== path) void refresh();
		previousPath.current = path;
	}, [path, refresh]);

	return data?.announcements.map(item => (
		<UrgentBanner key={item.id} item={item} now={data.now} userId={userId} />
	)) ?? null;
}
