import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVisibilityInterval } from "@/lib/hooks/use-visibility-interval";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import type {
  OperationTask,
  OperationTaskCounts,
  OperationTaskFailureSummary,
  OperationTaskListResult,
  OperationTaskSourceSummary,
  OperationTaskStatus,
} from "@/lib/operation-task/dto";
import { useOperationTasksLiveSignal } from "@/lib/ws/ws-client-store";

function taskTypesOf(tasks: readonly OperationTask[]): string[] {
  return Array.from(new Set(tasks.map((task) => task.taskType).filter((value): value is string => Boolean(value))));
}

function getRefreshPath(
  statusFilter: string,
  taskTypeFilter: string,
  sort: string,
  awaitingApprovalOnly = false,
  needle = "",
  sourceFilter = "all",
) {
  const params = new URLSearchParams();
  if (awaitingApprovalOnly) {
    params.set("status", "pending");
    params.set("awaitingApproval", "1");
  } else if (statusFilter === "attention") {
    params.set("status", "failed,running,pending");
  } else if (statusFilter !== "all") {
    params.set("status", statusFilter);
  }
  if (taskTypeFilter !== "all") params.set("taskType", taskTypeFilter);
  if (sourceFilter !== "all") params.set("source", sourceFilter);
  if (sort !== "recent") params.set("sort", sort);
  const trimmed = needle.trim();
  if (trimmed) params.set("q", trimmed);
  const query = params.toString();
  return `/api/operation-tasks${query ? `?${query}` : ""}`;
}

function getExportPath(
  statusFilter: string,
  taskTypeFilter: string,
  sort: string,
  needle = "",
  awaitingApprovalOnly = false,
  sourceFilter = "all",
) {
  const path = getRefreshPath(statusFilter, taskTypeFilter, sort, awaitingApprovalOnly, needle, sourceFilter);
  return `${path}${path.includes("?") ? "&" : "?"}format=csv`;
}

export type InitialTaskList = {
  initialTasks: OperationTask[];
  initialCounts?: OperationTaskCounts;
  initialSourceSummary?: OperationTaskSourceSummary[];
  initialFailureSummary?: OperationTaskFailureSummary[];
};

type TaskFilters = {
  statusFilter: string;
  taskTypeFilter: string;
  /** A command origin in lower case, or "all". */
  sourceFilter: string;
  sort: string;
  awaitingApprovalOnly: boolean;
  needle: string;
};

export function useOperationTaskList(
  { initialTasks, initialCounts, initialSourceSummary = [], initialFailureSummary = [] }: InitialTaskList,
  { statusFilter, taskTypeFilter, sourceFilter, sort, awaitingApprovalOnly, needle }: TaskFilters,
) {
  const { t } = useI18n();
  const [tasks, setTasks] = useState(initialTasks);
  const [counts, setCounts] = useState<OperationTaskCounts | null>(initialCounts ?? null);
  const [sourceSummary, setSourceSummary] = useState(initialSourceSummary);
  const [failureSummary, setFailureSummary] = useState(initialFailureSummary);
  const [debouncedNeedle, setDebouncedNeedle] = useState(needle);
  useEffect(() => {
    const trimmed = needle.trim();
    if (trimmed === debouncedNeedle.trim()) return;
    const timer = setTimeout(() => setDebouncedNeedle(trimmed), 250);
    return () => clearTimeout(timer);
  }, [needle, debouncedNeedle]);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Every type seen since the page opened, and the one in the address: the list on screen holds only the
  // chosen type once a type is chosen, and the select then offered nothing else to switch to.
  const [seenTaskTypes, setSeenTaskTypes] = useState<string[]>(() => taskTypesOf(initialTasks));
  const taskTypeOptions = useMemo(
    () => Array.from(new Set([...seenTaskTypes, ...(taskTypeFilter !== "all" ? [taskTypeFilter] : [])])).sort(),
    [seenTaskTypes, taskTypeFilter],
  );

  const refreshSequenceRef = useRef(0);
  const refreshAbortRef = useRef<AbortController | null>(null);
  const inFlightRefreshRef = useRef(false);
  const dirtySignalRef = useRef(false);
  const wsDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshRef = useRef<(queryOverride?: string) => Promise<void>>(async () => {});
  const queryKey = debouncedNeedle.trim();
  const filterKey = `${statusFilter}:${taskTypeFilter}:${sourceFilter}:${sort}:${awaitingApprovalOnly ? "1" : "0"}:${queryKey}`;
  const refresh = useCallback(async (queryOverride?: string) => {
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    const refreshSequence = ++refreshSequenceRef.current;
    const activeQuery = (queryOverride ?? queryKey).trim();
    const requestFilterKey = `${statusFilter}:${taskTypeFilter}:${sourceFilter}:${sort}:${awaitingApprovalOnly ? "1" : "0"}:${activeQuery}`;
    inFlightRefreshRef.current = true;
    dirtySignalRef.current = false;
    setRefreshing(true);
    setError(null);
    try {
      const data = await api.get<Partial<OperationTaskListResult>>(
        getRefreshPath(statusFilter, taskTypeFilter, sort, awaitingApprovalOnly, activeQuery, sourceFilter),
        { signal: controller.signal },
      );
      if (
        refreshSequence !== refreshSequenceRef.current ||
        (queryOverride === undefined && requestFilterKey !== filterKey)
      ) {
        return;
      }
      setTasks(data.tasks ?? []);
      if (data.counts) {
        setCounts(data.counts);
      }
      setSeenTaskTypes((seen) => {
        const added = taskTypesOf(data.tasks ?? []).filter((taskType) => !seen.includes(taskType));
        return added.length > 0 ? [...seen, ...added] : seen;
      });
      setSourceSummary(data.sourceSummary ?? []);
      setFailureSummary(data.failureSummary ?? []);
    } catch (err) {
      if (controller.signal.aborted || refreshSequence !== refreshSequenceRef.current) return;
      setError(getErrorMessage(err, t("operationTasks.refreshFailed")));
    } finally {
      if (refreshSequence === refreshSequenceRef.current) {
        inFlightRefreshRef.current = false;
        setRefreshing(false);
        if (dirtySignalRef.current) {
          dirtySignalRef.current = false;
          void refreshRef.current();
        }
      }
    }
  }, [statusFilter, taskTypeFilter, sourceFilter, sort, awaitingApprovalOnly, queryKey, filterKey, t]);

  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);

  const scheduleSignalRefresh = useCallback(() => {
    if (inFlightRefreshRef.current) {
      dirtySignalRef.current = true;
      return;
    }
    if (wsDebounceTimerRef.current !== null) return;
    wsDebounceTimerRef.current = setTimeout(() => {
      wsDebounceTimerRef.current = null;
      if (inFlightRefreshRef.current) {
        dirtySignalRef.current = true;
        return;
      }
      void refreshRef.current();
    }, 300);
  }, []);

  const { connected: wsConnected } = useOperationTasksLiveSignal(scheduleSignalRefresh);

  // Apply URL deep-link / non-default filter changes without requiring Apply.
  // Skip the first paint when filters are still the SSR defaults to keep initialTasks
  // and avoid a redundant fetch that races tests/mocks.
  const didSkipDefaultRefreshRef = useRef(false);
  useEffect(() => {
    const isDefault =
      statusFilter === "all" && taskTypeFilter === "all" && sourceFilter === "all" && sort === "recent" && !awaitingApprovalOnly && !queryKey;
    if (!didSkipDefaultRefreshRef.current) {
      didSkipDefaultRefreshRef.current = true;
      if (isDefault) return;
    }
    void refresh();
  }, [refresh, statusFilter, taskTypeFilter, sourceFilter, sort, awaitingApprovalOnly, queryKey]);

  useEffect(() => () => {
    if (wsDebounceTimerRef.current !== null) {
      clearTimeout(wsDebounceTimerRef.current);
      wsDebounceTimerRef.current = null;
    }
    refreshAbortRef.current?.abort();
  }, []);

  const hasInFlightTasks =
    (counts ? counts.running > 0 || counts.awaitingApproval > 0 : false) ||
    tasks.some((task) => task.status === "running" || task.status === "pending");
  // When WS is disconnected, keep polling even on empty/terminal pages (10s active / 30s idle).
  // When WS is connected, rely on live invalidations with a slow 60s safety-net reconciliation.
  const pollIntervalMs = wsConnected ? 60_000 : hasInFlightTasks ? 10_000 : 30_000;
  useVisibilityInterval(() => {
    void refresh();
  }, pollIntervalMs);

  const sliceCounts = tasks.reduce<Record<OperationTaskStatus, number>>(
    (acc, task) => {
      acc[task.status] = (acc[task.status] ?? 0) + 1;
      return acc;
    },
    {} as Record<OperationTaskStatus, number>,
  );
  const awaitingApprovalCount = tasks.filter((task) => task.rawStatus === "PENDING_APPROVAL").length;
  const effectiveCounts: OperationTaskCounts = counts ?? {
    all: tasks.length,
    running: sliceCounts.running ?? 0,
    awaitingApproval: awaitingApprovalCount,
    failed: sliceCounts.failed ?? 0,
    rejected: sliceCounts.rejected ?? 0,
  };

  return {
    tasks,
    effectiveCounts,
    sourceSummary,
    failureSummary,
    taskTypeOptions,
    filterKey,
    exportPath: getExportPath(statusFilter, taskTypeFilter, sort, needle, awaitingApprovalOnly, sourceFilter),
    wsConnected,
    refresh,
    refreshing,
    error,
    setError,
  };
}
