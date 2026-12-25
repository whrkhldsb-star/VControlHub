"use client";

import { useCallback, useRef, useState } from "react";

import { formatTime } from "@/lib/datetime/format";
import { useBrowserStorageSnapshot } from "@/lib/hooks/use-browser-storage-snapshot";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useResourcePolling } from "@/lib/http/use-resource-polling";
import { browserT as t } from "@/lib/i18n/browser-translations";
import { getRefreshIntervalFromStorage, REFRESH_PREFERENCES_STORAGE_KEY } from "@/lib/preferences/refresh-interval";

import type { HealthOverview, MetricPoint } from "./fleet-types";

function readRefreshInterval(storage: Storage): number {
  return getRefreshIntervalFromStorage(storage, 30);
}

/**
 * The fleet's state for /vps-status, asked again at the interval of the refresh preference (0 = by hand only), and
 * the last day of one server on request.
 */
export function useFleetHealth(locale: "zh" | "en") {
  const [history, setHistory] = useState<Record<string, MetricPoint[]>>({});
  const [historyErrors, setHistoryErrors] = useState<Record<string, string>>({});
  const refreshIntervalSeconds = useBrowserStorageSnapshot(
    REFRESH_PREFERENCES_STORAGE_KEY,
    readRefreshInterval,
    30,
    "vps-preferences-updated",
  );
  const historyGenByServerRef = useRef<Record<string, number>>({});
  const fleet = useResourcePolling<HealthOverview>({
    key: "fleet",
    fetcher: () => api.get<HealthOverview>("/api/health"),
    intervalSeconds: refreshIntervalSeconds,
    errorFallback: t("healthPage.error.loadStatus", locale),
  });

  const fetchHistory = useCallback(
    async (serverId: string) => {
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
    [locale],
  );

  return {
    overview: fleet.data,
    history,
    historyErrors,
    loadError: fleet.error,
    lastRefresh: fleet.updatedAt === null ? "" : formatTime(new Date(fleet.updatedAt), locale),
    isRefreshing: fleet.loading || fleet.refreshing,
    refreshIntervalSeconds,
    fetchHealth: fleet.refresh,
    fetchHistory,
  };
}
