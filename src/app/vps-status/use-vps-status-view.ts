"use client";

/**
 * Business state for the VPS fleet status page: health polling data
 * (via the shared `useHealthData` hook), filter / view-mode / expand
 * state, and derived labels. Extracted 1:1 from `vps-status-client.tsx`.
 */

import { useEffect, useMemo, useState } from "react";

import { useI18n } from "@/lib/i18n/use-locale";
import { getRefreshIntervalLabel } from "@/lib/preferences/refresh-interval";
import { writeLocalStorageValue } from "@/lib/browser-storage";
import { useBrowserStorageSnapshot } from "@/lib/hooks/use-browser-storage-snapshot";
import { useUrlQueryState } from "@/lib/hooks/use-url-query-state";

import { useHealthData } from "@/app/health/use-health-data";

export type VpsStatusFilter = "all" | "online" | "issue";
export type VpsStatusViewMode = "cards" | "table";

const VPS_STATUS_VIEW_MODE_KEY = "vch.vpsStatus.viewMode";

export function normalizeVpsStatusFilter(value: string): VpsStatusFilter {
	return value === "online" || value === "issue" ? value : "all";
}

function readViewMode(storage: Storage): VpsStatusViewMode {
	const saved = storage.getItem(VPS_STATUS_VIEW_MODE_KEY);
	return saved === "table" ? "table" : "cards";
}

export function useVpsStatusView() {
	const { locale, t } = useI18n();
	const {
		overview,
		history,
		historyErrors,
		loadError,
		lastRefresh,
		isRefreshing,
		refreshIntervalSeconds,
		fetchHealth,
		fetchHistory,
	} = useHealthData({ locale, mode: "vps" });

	// Filter lives in the URL (like docker's serverId) so refresh/navigation
	// and shared links keep the selected view; view-mode stays in localStorage.
	const { state: queryState, setField: setQueryField } = useUrlQueryState({ filter: "all", server: "" });
	// The server a link names (from its details) stands first, with its last day drawn.
	const namedServer = queryState.server;
	const [expandedServer, setExpandedServer] = useState<string | null>(namedServer || null);
	useEffect(() => {
		if (namedServer) void fetchHistory(namedServer);
	}, [namedServer, fetchHistory]);
	const filter = normalizeVpsStatusFilter(queryState.filter);
	const setFilter = (next: VpsStatusFilter) => setQueryField("filter", next);
	const viewMode = useBrowserStorageSnapshot(VPS_STATUS_VIEW_MODE_KEY, readViewMode, "cards");

	const setViewModePersist = (mode: VpsStatusViewMode) => {
		writeLocalStorageValue(VPS_STATUS_VIEW_MODE_KEY, mode);
	};

	const filteredServers = useMemo(() => {
		// Keep actionable problems in reach even before a filter is selected; what somebody switched off comes last.
		const rank = (server: { serverId: string; enabled: boolean; status: string }) => (server.serverId === namedServer ? -1 : !server.enabled ? 2 : server.status === "healthy" ? 1 : 0);
		const list = [...(overview?.servers ?? [])].sort((a, b) => rank(a) - rank(b));
		if (filter === "online") {
			// Reachable via SSH/probe (includes resource-critical and unmeasured-CPU online hosts). Offline/disabled excluded.
			return list.filter(
				(s) => s.status === "healthy" || s.status === "warning" || s.status === "critical" || s.status === "unknown",
			);
		}
		if (filter === "issue") {
			return list.filter(
				(s) =>
					s.status === "warning" ||
					s.status === "critical" ||
					s.status === "offline" ||
					s.status === "unknown",
			);
		}
		return list;
	}, [overview, filter, namedServer]);

	const toggleExpand = async (serverId: string) => {
		if (expandedServer === serverId) {
			setExpandedServer(null);
			return;
		}
		setExpandedServer(serverId);
		await fetchHistory(serverId);
	};

	const loading = overview === null && loadError === null;
	const intervalLabel =
		refreshIntervalSeconds <= 0
			? t("healthPage.ui.autoRefreshOff")
			: getRefreshIntervalLabel(refreshIntervalSeconds, t);

	return {
		locale,
		t,
		overview,
		history,
		historyErrors,
		loadError,
		lastRefresh,
		isRefreshing,
		refreshIntervalSeconds,
		fetchHealth: async () => {
			await Promise.all([fetchHealth(), expandedServer && fetchHistory(expandedServer)]);
		},
		namedServer,
		expandedServer,
		setExpandedServer,
		filter,
		setFilter,
		viewMode,
		setViewModePersist,
		filteredServers,
		toggleExpand,
		loading,
		intervalLabel,
	};
}
