import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "@/lib/http/api-client";
import { useLiveTaskPolling } from "@/lib/hooks/use-live-task-polling";
import { useI18n } from "@/lib/i18n/use-locale";
import type {
  OperationTask,
  OperationTaskCounts,
  OperationTaskFailureSummary,
  OperationTaskListResult,
  OperationTaskSourceSummary,
  OperationTaskStatus,
} from "@/lib/operation-task/dto";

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
  apiTokenId = "",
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
  if (apiTokenId) params.set("apiTokenId", apiTokenId);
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
  apiTokenId = "",
) {
  const path = getRefreshPath(statusFilter, taskTypeFilter, sort, awaitingApprovalOnly, needle, sourceFilter, apiTokenId);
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
  apiTokenId?: string;
  sort: string;
  awaitingApprovalOnly: boolean;
  needle: string;
};


/** A task that runs or waits for a decision: the list is asked for more often meanwhile. */
function hasInFlightTasks({ counts, tasks = [] }: Partial<OperationTaskListResult>): boolean {
  return (counts ? counts.running > 0 || counts.awaitingApproval > 0 : false)
    || tasks.some((task) => task.status === "running" || task.status === "pending");
}

export function useOperationTaskList(
  { initialTasks, initialCounts, initialSourceSummary = [], initialFailureSummary = [] }: InitialTaskList,
  { statusFilter, taskTypeFilter, sourceFilter, sort, awaitingApprovalOnly, needle, apiTokenId }: TaskFilters,
) {
  const { t } = useI18n();
  // The search box asks once the typing pauses; the other filters and the refresh button ask at once.
  const [queryKey, setQueryKey] = useState(needle.trim());
  useEffect(() => {
    const trimmed = needle.trim();
    if (trimmed === queryKey) return;
    const timer = setTimeout(() => setQueryKey(trimmed), 250);
    return () => clearTimeout(timer);
  }, [needle, queryKey]);
  const filterKey = `${apiTokenId ?? ""}:${statusFilter}:${taskTypeFilter}:${sourceFilter}:${sort}:${awaitingApprovalOnly ? "1" : "0"}:${queryKey}`;

  // Every type seen since the page opened, and the one in the address: the list on screen holds only the
  // chosen type once a type is chosen, and the select then offered nothing else to switch to.
  const [seenTaskTypes, setSeenTaskTypes] = useState<string[]>(() => taskTypesOf(initialTasks));
  const taskTypeOptions = useMemo(
    () => Array.from(new Set([...seenTaskTypes, ...(taskTypeFilter !== "all" ? [taskTypeFilter] : [])])).sort(),
    [seenTaskTypes, taskTypeFilter],
  );

  // The server rendered the list of the filters in the address.
  const [firstAnswer] = useState<Partial<OperationTaskListResult>>(() => ({
    tasks: initialTasks, counts: initialCounts, sourceSummary: initialSourceSummary, failureSummary: initialFailureSummary,
  }));
  const [inFlight, setInFlight] = useState(() => hasInFlightTasks(firstAnswer));

  // Without live invalidations the page keeps asking, every 10 s while a task runs or waits and every 30 s
  // otherwise; with them, a slow 60 s reconciliation is enough.
  const list = useLiveTaskPolling<Partial<OperationTaskListResult>>({
    key: filterKey,
    fetcher: (signal) => api.get<Partial<OperationTaskListResult>>(
      getRefreshPath(statusFilter, taskTypeFilter, sort, awaitingApprovalOnly, queryKey, sourceFilter, apiTokenId),
      { signal },
    ),
    initialData: firstAnswer,
    intervalSeconds: inFlight ? 10 : 30,
    liveIntervalSeconds: 60,
    coalesceMs: 300,
    errorFallback: t("operationTasks.refreshFailed"),
    onSuccess: (data) => {
      setInFlight(hasInFlightTasks(data));
      setSeenTaskTypes((seen) => {
        const added = taskTypesOf(data.tasks ?? []).filter((taskType) => !seen.includes(taskType));
        return added.length > 0 ? [...seen, ...added] : seen;
      });
    },
  });
  const { refresh: refreshNow } = list;

  // The refresh button reads what the search box says now, without waiting for the pause.
  const refresh = useCallback(async (query?: string) => {
    const trimmed = query?.trim();
    if (trimmed !== undefined && trimmed !== queryKey) setQueryKey(trimmed);
    else await refreshNow();
  }, [queryKey, refreshNow]);

  const answer = list.data ?? firstAnswer;
  const tasks = answer.tasks ?? [];
  const sliceCounts = tasks.reduce<Record<OperationTaskStatus, number>>(
    (acc, task) => {
      acc[task.status] = (acc[task.status] ?? 0) + 1;
      return acc;
    },
    {} as Record<OperationTaskStatus, number>,
  );
  const awaitingApprovalCount = tasks.filter((task) => task.rawStatus === "PENDING_APPROVAL").length;
  const effectiveCounts: OperationTaskCounts = answer.counts ?? {
    all: tasks.length,
    running: sliceCounts.running ?? 0,
    awaitingApproval: awaitingApprovalCount,
    failed: sliceCounts.failed ?? 0,
    rejected: sliceCounts.rejected ?? 0,
  };

  return {
    tasks,
    effectiveCounts,
    sourceSummary: answer.sourceSummary ?? [],
    failureSummary: answer.failureSummary ?? [],
    taskTypeOptions,
    filterKey,
    exportPath: getExportPath(statusFilter, taskTypeFilter, sort, needle, awaitingApprovalOnly, sourceFilter, apiTokenId),
    wsConnected: list.connected,
    refresh,
    refreshing: list.refreshing,
    error: list.error,
  };
}
