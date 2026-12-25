import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { api } from "@/lib/http/api-client";
import { ApiError } from "@/lib/http/api-client-error";
import { useRefreshInterval } from "@/lib/preferences/use-refresh-interval";
import { useI18n } from "@/lib/i18n/use-locale";
import { useVisibilityInterval } from "@/lib/hooks/use-visibility-interval";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { useResourcePolling } from "@/lib/http/use-resource-polling";
import type { Container, ContainerStats, DockerScope } from "./docker-helpers";
import { describeFailure, getErrorMessage } from "@/lib/http/error-message";

type ContainerListResponse = {
  data?: Container[];
  error?: string;
  dockerScope?: DockerScope;
  dockerAvailable?: boolean;
  dockerIssue?: string;
  message?: string;
  installHint?: string;
};

const emptyContainers: Container[] = [];

export function useDockerInventory(selectedServerId: string, invalidTarget: boolean, canManageHubHost: boolean) {
  const { t, locale } = useI18n();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [inventory, setInventory] = useState<{
    serverId: string;
    containers: Container[];
    dockerScope: DockerScope | null;
    failed: boolean;
    sshFailed: boolean;
  } | null>(null);

  const fetcher = useCallback(async (signal: AbortSignal): Promise<ContainerListResponse> => {
    if (invalidTarget || (!selectedServerId && !canManageHubHost)) {
      return { error: t(invalidTarget ? "dockerPage.invalidTarget" : "dockerPage.error.noTargets") };
    }
    const url = selectedServerId
      ? `/api/docker/containers?serverId=${encodeURIComponent(selectedServerId)}`
      : "/api/docker/containers";
    const data = await api.get<ContainerListResponse | Container[]>(url, { signal });
    return Array.isArray(data) ? { data } : data;
  }, [t, selectedServerId, canManageHubHost, invalidTarget]);

  const current = inventory?.serverId === selectedServerId ? inventory : null;
  const containers = current?.containers ?? emptyContainers;
  const dockerScope = current?.dockerScope ?? null;
  function updateList(data: ContainerListResponse) {
    const unavailable = data.dockerAvailable === false;
    const message = data.dockerIssue && data.message
      ? [data.message, data.installHint].filter(Boolean).join(" ")
      : data.error || (unavailable ? t("dockerPage.error.fetch") : "");
    setLoading(false);
    setError(message);
    setInventory({
      serverId: selectedServerId,
      containers: unavailable ? emptyContainers : Array.isArray(data.data) ? data.data : containers,
      dockerScope: data.dockerScope ?? dockerScope,
      failed: Boolean(message),
      sshFailed: data.dockerIssue === "ssh",
    });
  }

  const { refresh: fetchContainers } = useResourcePolling({
    // The answer carries sentences in the page's language: a language switch reads it again.
    key: JSON.stringify([selectedServerId, invalidTarget, canManageHubHost, locale]),
    fetcher,
    intervalSeconds: 0,
    onSuccess: updateList,
    onError: (cause) => {
      const body = cause instanceof ApiError ? cause.body : {};
      updateList({
        error: getErrorMessage(cause, t("dockerPage.error.fetch")),
        dockerIssue: typeof body.dockerIssue === "string" ? body.dockerIssue : undefined,
        message: typeof body.message === "string" ? body.message : undefined,
        installHint: typeof body.installHint === "string" ? body.installHint : undefined,
      });
    },
  });

  const { grouped, ungrouped } = useMemo(() => {
    const groups = new Map<string, Container[]>();
    const loose: Container[] = [];
    for (const container of containers) {
      const project = container.Labels?.["com.docker.compose.project"];
      if (project) {
        const list = groups.get(project) ?? [];
        list.push(container);
        groups.set(project, list);
      } else {
        loose.push(container);
      }
    }
    return {
      grouped: Array.from(groups.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([project, groupContainers]) => ({ project, containers: groupContainers })),
      ungrouped: loose,
    };
  }, [containers]);

  return {
    containers, grouped, ungrouped, projectCount: grouped.length, dockerScope, fetchContainers,
    loading: loading || !current, setLoading, listFailed: current?.failed ?? false,
    sshFailed: current?.sshFailed ?? false,
    error: current ? error : "", clearError: () => setError(""),
  };
}

export function useDockerLogs(selectedServerId: string, selectedServerIdRef: RefObject<string>) {
  const { t } = useI18n();
  const [logsId, setLogsId] = useState<string | null>(null);
  const [logs, setLogs] = useState("");
  const [logTail, setLogTail] = useState(50);
  const logsCloseButtonRef = useRef<HTMLButtonElement | null>(null);
  const logsReqRef = useRef<{ id: string; serverId: string } | null>(null);
  const closeLogsDialog = useCallback(() => {
    logsReqRef.current = null;
    setLogsId(null);
  }, []);

  const fetchLogs = async (id: string, tail = logTail) => {
    setLogTail(tail);
    setLogsId(id);
    setLogs("");
    const serverAtFetch = selectedServerId;
    const request = { id, serverId: serverAtFetch };
    logsReqRef.current = request;
    try {
      const params = new URLSearchParams({ logs: id, tail: String(tail) });
      if (serverAtFetch) params.set("serverId", serverAtFetch);
      const data = await api.get<{ data: unknown }>(`/api/docker/containers?${params}`);
      // Drop stale responses after container switch or host change (mirrors fetchStats).
      const active = logsReqRef.current;
      if (active !== request || selectedServerIdRef.current !== serverAtFetch) return;
      setLogs(typeof data.data === "string" ? data.data : JSON.stringify(data.data, null, 2));
    } catch (err) {
      const active = logsReqRef.current;
      if (active !== request || selectedServerIdRef.current !== serverAtFetch) return;
      setLogs(describeFailure(t("dockerPage.error.logs"), err));
    }
  };

  return { logs, logsId, logTail, fetchLogs, closeLogsDialog, logsCloseButtonRef };
}

export function useDockerStats(containers: Container[], selectedServerId: string) {
  const [stats, setStats] = useState<Record<string, ContainerStats>>({});
  const [statsAutoRefresh, setStatsAutoRefresh] = useState(false);
  const refreshIntervalSeconds = useRefreshInterval(30);
  const [statsHost, setStatsHost] = useState(selectedServerId);
  if (statsHost !== selectedServerId) {
    setStatsHost(selectedServerId);
    setStats({});
  }
  const fetching = useRef(new Map<string, { signal?: AbortSignal }>());
  useEffect(() => {
    const requests = fetching.current;
    return () => requests.clear();
  }, [selectedServerId]);
  const runningContainers = useMemo(
    () => containers.filter((container) => container.State === "running").slice(0, 12),
    [containers],
  );

  const fetchStats = async (id: string, signal?: AbortSignal) => {
    const active = fetching.current.get(id);
    if (active && !active.signal?.aborted) return;
    const request = { signal };
    fetching.current.set(id, request);
    const serverAtFetch = selectedServerId;
    try {
      const statsParams = new URLSearchParams({ stats: id });
      if (serverAtFetch) statsParams.set("serverId", serverAtFetch);
      const data = await api.get<{ data?: ContainerStats }>(`/api/docker/containers?${statsParams}`, { signal });
      // Drop stale results after server switch.
      if (signal?.aborted || fetching.current.get(id) !== request) return;
      const stats = data.data;
      if (stats) {
        setStats((prev) => ({ ...prev, [id]: stats }));
      }
    } catch {
      // Stats are best-effort telemetry; a failed probe must not surface
      // as an unhandled rejection. The auto-refresh cycle retries when
      // enabled.
    } finally {
      if (fetching.current.get(id) === request) fetching.current.delete(id);
    }
  };

  useApiResource({
    key: runningContainers.length ? JSON.stringify([selectedServerId, ...runningContainers.map(({ Id }) => Id)]) : null,
    fetcher: (signal) => Promise.all(runningContainers
      .filter(({ Id }) => !stats[Id])
      .map(({ Id }) => fetchStats(Id, signal))),
  });

  useVisibilityInterval(() => {
    for (const container of runningContainers) void fetchStats(container.Id);
  }, statsAutoRefresh && refreshIntervalSeconds > 0 && runningContainers.length > 0 ? refreshIntervalSeconds * 1000 : null);

  return { stats, statsAutoRefresh, setStatsAutoRefresh, fetchStats, runningContainers, refreshIntervalSeconds };
}
