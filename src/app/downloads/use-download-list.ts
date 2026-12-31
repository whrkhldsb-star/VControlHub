import { useMemo, useRef, useState } from "react";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { useUrlQueryState } from "@/lib/hooks/use-url-query-state";
import { useLiveTaskPolling } from "@/lib/hooks/use-live-task-polling";
import { getErrorMessage, type DownloadTask, type GlobalStat } from "./downloads-shared";

const UNCATEGORIZED_FILTER = "__uncategorized";

function useDownloadFilters() {
  const { state: urlFilters, patch, setState } = useUrlQueryState({
    taskId: "",
    status: "ALL",
    // Default "all" means no category filter. Empty string is reserved for the
    // uncategorized chip (tasks with null/empty category) so it can round-trip
    // through the URL without collapsing to "no filter".
    category: "all",
  });
  const filter = urlFilters.status || "ALL";
  const categoryFilter =
    urlFilters.category === "all"
      ? null
      : urlFilters.category === UNCATEGORIZED_FILTER
        ? ""
        : urlFilters.category;
  const setFilter = (status: string) => patch({ status, taskId: "" });
  const setCategoryFilter = (value: string | null) =>
    patch({ category: value === null ? "all" : value || UNCATEGORIZED_FILTER, taskId: "" });
  function replaceFocus(taskId: string) {
    // A late submit must not undo a filter change or a new task link.
    setState(current => current === urlFilters ? { taskId, status: "ALL", category: "all" } : current);
  }
  return { taskId: urlFilters.taskId, filter, categoryFilter, setFilter, setCategoryFilter, replaceFocus };
}

type DownloadPage = { tasks: DownloadTask[]; globalStat: GlobalStat; nextCursor: string | null };
type DownloadSnapshot = { key: string; pages: DownloadPage[] };
type ListFailure = { query: string; message: string; more: boolean; fromStart: boolean };

function isActive(task: DownloadTask) {
  return task.status === "RUNNING" || task.status === "PENDING";
}

async function readPages(query: string, signal: AbortSignal, current: DownloadPage[], more: boolean, rebuild: boolean) {
  const pages: DownloadPage[] = more && !rebuild ? [...current] : [];
  const pageCount = Math.max(1, current.length) + Number(more);
  while (pages.length < pageCount) {
    const nextCursor = pages.at(-1)?.nextCursor;
    if (pages.length && !nextCursor) break;
    // Always discover new tasks at the head. A changed boundary invalidates the
    // entire tail, even a historical page without active tasks.
    const cached = current[pages.length];
    if (!rebuild && pages.length && cached && !cached.tasks.some(isActive)) {
      pages.push(cached);
      continue;
    }
    const params = new URLSearchParams(query);
    if (nextCursor) params.set("cursor", nextCursor);
    const url = params.size ? `/api/downloads?${params}` : "/api/downloads";
    const page = await api.get<DownloadPage>(url, { signal });
    signal.throwIfAborted();
    if (page.nextCursor !== cached?.nextCursor) rebuild = true;
    pages.push(page);
  }
  return pages;
}

export function useDownloadList() {
  const { t, locale } = useI18n();
  const filters = useDownloadFilters();
  const { filter, categoryFilter } = filters;
  const params = new URLSearchParams();
  if (filters.taskId) params.set("taskId", filters.taskId);
  if (filter !== "ALL") params.set("status", filter);
  if (categoryFilter !== null) params.set("category", categoryFilter || UNCATEGORIZED_FILTER);
  const query = params.toString();
  const key = `${locale}:${query}`;

  const [failure, setFailure] = useState<ListFailure | null>(null);
  const failed = failure?.query === query ? failure : null;
  const [loadingMore, setLoadingMore] = useState(false);
  const request = useRef<{ controller?: AbortController; moreFor?: string; fromStart?: boolean; rebuild?: boolean }>({});

  function finish() {
    const more = request.current.moreFor === query;
    request.current = {};
    setLoadingMore(false);
    return more;
  }

  // The poller alone queues reads and publishes a snapshot. When a refresh supersedes
  // a page request, read the extra page from the new chain of cursors as well.
  const [active, setActive] = useState(false);
  const list = useLiveTaskPolling<DownloadSnapshot>({
    key,
    intervalSeconds: 5,
    liveIntervalSeconds: active ? 5 : 30,
    coalesceMs: 1_500,
    async fetcher(signal) {
      const pending = request.current;
      if (pending.moreFor !== query) pending.moreFor = undefined;
      const more = pending.moreFor === query;
      // A failed rebuild may have followed deletion of the old cursor itself.
      pending.fromStart = Boolean(pending.rebuild || pending.controller || failed?.fromStart);
      pending.controller = new AbortController();
      const combined = AbortSignal.any([signal, pending.controller.signal]);
      return { key, pages: await readPages(query, combined, current?.pages ?? [], more, pending.fromStart) };
    },
    onSuccess(snapshot) {
      setActive(snapshot.pages.some(page => page.tasks.some(isActive)));
      const more = finish();
      // Refreshing already-loaded pages does not answer a failed "load more".
      setFailure(!more && snapshot.pages.at(-1)?.nextCursor && failed?.more ? { ...failed, fromStart: false } : null);
    },
    onError(error) {
      const fromStart = Boolean(request.current.fromStart);
      const more = finish() || Boolean(failed?.more);
      setFailure({ query, more, fromStart, message: getErrorMessage(error, t("downloadsPage.error.loadList")) });
    },
  });
  const current: DownloadSnapshot | null = list.data?.key === key ? list.data : null;
  const nextCursor = current?.pages.at(-1)?.nextCursor ?? null;

  function refresh() {
    request.current.rebuild = true;
    request.current.controller?.abort();
    return list.refresh();
  }

  function showCreated(taskId = "") {
    if (filters.taskId) filters.replaceFocus(taskId);
    else void refresh();
  }

  function loadMore() {
    if (!nextCursor || request.current.moreFor === query) return;
    request.current.moreFor = query;
    setLoadingMore(true);
    request.current.controller?.abort();
    void list.refresh();
  }

  function updateTask(taskId: string, change: Partial<DownloadTask> | null, { reload = true } = {}) {
    if (!change && filters.taskId === taskId) {
      filters.replaceFocus("");
      return;
    }
    list.setData((snapshot) => snapshot && ({
      ...snapshot,
      pages: snapshot.pages.map((page) => ({
        ...page,
        tasks: change
          ? page.tasks.map((task) => task.id === taskId ? { ...task, ...change } : task)
          : page.tasks.filter((task) => task.id !== taskId),
      })),
    }));
    // A row refresh supplies the new fields itself. Any older list read still
    // needs replacing so it cannot restore a removed row or a withdrawn link.
    if (reload || request.current.controller) void refresh();
  }

  const tasks = useMemo(() => {
    const rows = new Map<string, DownloadTask>();
    for (const page of current?.pages ?? []) {
      for (const task of page.tasks) rows.set(task.id, task);
    }
    return [...rows.values()];
  }, [current]);
  const filteredTasks = tasks
    .filter((t) => filter === "ALL" || t.status === filter)
    .filter((t) => categoryFilter === null || (t.category ?? "") === categoryFilter);
  return {
    filters, tasks, filteredTasks, nextCursor,
    globalStat: current?.pages.find((page) => page.globalStat && page.tasks.some(isActive))?.globalStat ?? null,
    loading: !current && !failed, loadFailed: failed?.message ?? "", loadingMore,
    refresh, showCreated, loadMore, retry: failed?.more ? loadMore : refresh, updateTask,
  };
}

export type DownloadList = ReturnType<typeof useDownloadList>;
