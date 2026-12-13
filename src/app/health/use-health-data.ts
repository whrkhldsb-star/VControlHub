/**
 * useHealthData — encapsulates data-fetching for the split health surfaces:
 *   - mode "system": platform self-check only (`/api/system-health`)
 *   - mode "vps": fleet overview + per-server history (`/api/health`)
 *   - mode "all": legacy combined (kept for tests)
 *
 * Auto-refresh interval always comes from the shared Settings preference
 * (`vps-preferences.autoRefreshInterval`) via localStorage +
 * `vps-preferences-updated` / `storage` events — same as monitoring/docker.
 */
"use client";

import { useCallback, useRef, useState } from "react";

import { api } from "@/lib/http/api-client";
import { formatTime } from "@/lib/datetime/format";
import { browserT as t } from "@/lib/i18n/browser-translations";
import { getRefreshIntervalFromStorage } from "@/lib/preferences/refresh-interval";
import { REFRESH_PREFERENCES_STORAGE_KEY } from "@/lib/preferences/refresh-interval";
import { useBrowserStorageSnapshot } from "@/lib/hooks/use-browser-storage-snapshot";
import { getErrorMessage } from "@/lib/http/error-message";
import { useResourcePolling } from "@/lib/http/use-resource-polling";

import type {
	HealthOverview,
	MetricPoint,
	SystemHealthReport,
} from "./health-types";

export type HealthDataMode = "all" | "system" | "vps";

function isSystemHealthReport(value: unknown): value is SystemHealthReport {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as { generatedAt?: unknown; summary?: unknown; checks?: unknown };
	return (
		typeof candidate.generatedAt === "string" &&
		typeof candidate.summary === "object" &&
		Array.isArray(candidate.checks)
	);
}

const idle = async () => {};

function readRefreshInterval(storage: Storage): number {
	return getRefreshIntervalFromStorage(storage, 30);
}

export interface UseHealthDataOptions {
	/** Initial system-health report from the server, so we can render synchronously. */
	initialSystemHealth?: SystemHealthReport | null;
	/** UI locale ("zh" | "en") — picks translated error messages. */
	locale: "zh" | "en";
	/** Which data surfaces to load. Default "all" for backward compatibility. */
	mode?: HealthDataMode;
}

export interface UseHealthDataReturn {
	overview: HealthOverview | null;
	systemHealth: SystemHealthReport | null;
	history: Record<string, MetricPoint[]>;
	historyErrors: Record<string, string>;
	loadError: string | null;
	lastRefresh: string;
	isRefreshing: boolean;
	autoRefresh: boolean;
	refreshIntervalSeconds: number;
	fetchHealth: () => Promise<void>;
	fetchSystemHealth: () => Promise<void>;
	fetchHistory: (serverId: string) => Promise<void>;
	setAutoRefresh: (value: boolean) => void;
}

export function useHealthData({
	initialSystemHealth,
	locale,
	mode = "all",
}: UseHealthDataOptions): UseHealthDataReturn {
	const wantVps = mode === "all" || mode === "vps";
	const wantSystem = mode === "all" || mode === "system";

	const [history, setHistory] = useState<Record<string, MetricPoint[]>>({});
	const [historyErrors, setHistoryErrors] = useState<Record<string, string>>({});
	const [lastRefresh, setLastRefresh] = useState<string>("");
	const refreshIntervalSeconds = useBrowserStorageSnapshot(
		REFRESH_PREFERENCES_STORAGE_KEY,
		readRefreshInterval,
		30,
		"vps-preferences-updated",
	);
	const [autoRefresh, setAutoRefresh] = useState(true);
	const historyGenByServerRef = useRef<Record<string, number>>({});
	// Fleet auto-refresh belongs on /vps-status only (mode "vps" | "all"); the system self-check alone is a snapshot.
	const pollSeconds = wantVps && autoRefresh && refreshIntervalSeconds > 0 ? refreshIntervalSeconds : 0;
	const loadStatusFailed = useCallback((error: unknown) => getErrorMessage(error, t("healthPage.error.loadStatus", locale)), [locale]);
	const markRefreshed = useCallback(() => setLastRefresh(formatTime(new Date(), locale)), [locale]);

	const fleet = useResourcePolling<HealthOverview>({
		fetcher: useCallback(() => api.get<HealthOverview>("/api/health"), []),
		intervalSeconds: pollSeconds,
		enabled: wantVps,
		onSuccess: markRefreshed,
		getErrorMessage: loadStatusFailed,
	});
	// An unexpected payload must not leave the system page looking healthy: it fails like an unanswered request.
	const system = useResourcePolling<SystemHealthReport>({
		fetcher: useCallback(async () => {
			const report = await api.get("/api/system-health");
			if (!isSystemHealthReport(report)) throw new Error(t("healthPage.error.loadStatus", locale));
			return report;
		}, [locale]),
		intervalSeconds: pollSeconds,
		enabled: wantSystem,
		onSuccess: markRefreshed,
		getErrorMessage: loadStatusFailed,
	});
	const overview = fleet.data;
	const systemHealth = system.data ?? initialSystemHealth ?? null;
	// On the system-only page its own failure is the page's; beside the fleet it stays quiet.
	const loadError = fleet.error ?? (wantVps ? null : system.error);
	const isRefreshing = fleet.loading || fleet.refreshing || system.loading || system.refreshing;
	const fetchHealth = wantVps ? fleet.refresh : idle;
	const fetchSystemHealth = wantSystem ? system.refresh : idle;

	const fetchHistory = useCallback(
		async (serverId: string) => {
			if (!wantVps) return;
			const gen = (historyGenByServerRef.current[serverId] ?? 0) + 1;
			historyGenByServerRef.current[serverId] = gen;
			try {
				const data = await api.get<{ history?: MetricPoint[] }>(
					`/api/health?historyFor=${serverId}&hours=24`,
				);
				if (historyGenByServerRef.current[serverId] !== gen) return;
				setHistory((prev) => ({ ...prev, [serverId]: data.history ?? [] }));
				setHistoryErrors((prev) => {
					const next = { ...prev };
					delete next[serverId];
					return next;
				});
			} catch (error) {
				if (historyGenByServerRef.current[serverId] !== gen) return;
				setHistoryErrors((prev) => ({
					...prev,
					[serverId]: getErrorMessage(error, t("healthPage.error.loadHistory", locale)),
				}));
			}
		},
		[locale, wantVps],
	);

	return {
		overview,
		systemHealth,
		history,
		historyErrors,
		loadError,
		lastRefresh,
		isRefreshing,
		autoRefresh,
		refreshIntervalSeconds,
		fetchHealth,
		fetchSystemHealth,
		fetchHistory,
		setAutoRefresh,
	};
}
