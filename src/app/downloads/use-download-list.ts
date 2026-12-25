import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { useUrlQueryState } from "@/lib/hooks/use-url-query-state";
import { useResourcePolling } from "@/lib/http/use-resource-polling";
import { getErrorMessage, type DownloadTask, type GlobalStat } from "./downloads-shared";

const UNCATEGORIZED_FILTER = "__uncategorized";

function useDownloadFilters() {
  const { state: urlFilters, setField: setUrlFilter } = useUrlQueryState({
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
  const setFilter = (value: string) => setUrlFilter("status", value);
  const setCategoryFilter = (value: string | null) =>
    setUrlFilter(
      "category",
      value === null ? "all" : value || UNCATEGORIZED_FILTER,
    );
  return { filter, categoryFilter, setFilter, setCategoryFilter };
}

export function useDownloadList() {
  const { t, locale } = useI18n();
  const filters = useDownloadFilters();
  const { filter, categoryFilter } = filters;
  const [tasks, setTasks] = useState<DownloadTask[]>([]);
  const [globalStat, setGlobalStat] = useState<GlobalStat>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const nextCursorRef = useRef<string | null>(null);
  const loadedFilterKeyRef = useRef("");
  const currentFilterKeyRef = useRef("");
  const loadedPageCountRef = useRef(1);
  const requestInFlightRef = useRef<"refresh" | "more" | null>(null);
  const pendingRefreshRef = useRef(false);
  const pendingPageFilterRef = useRef<string | null>(null);
  const listControllerRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      listControllerRef.current?.abort();
    };
  }, []);
  const filterKey = `${filter}:${categoryFilter ?? "all"}`;
  useEffect(() => {
    if (currentFilterKeyRef.current !== filterKey) {
      pendingPageFilterRef.current = null;
      listControllerRef.current?.abort();
    }
    currentFilterKeyRef.current = filterKey;
  }, [filterKey]);

  const fetchTasks = useCallback(async (loadMore = false): Promise<void> => {
    // Serialize paging and polling so a slow page cannot overwrite a refresh.
    if (requestInFlightRef.current) {
      if (!loadMore) pendingRefreshRef.current = true;
      else if (requestInFlightRef.current === "refresh" && loadedFilterKeyRef.current === filterKey) {
        pendingPageFilterRef.current = filterKey;
      }
      return;
    }
    if (loadMore && (!nextCursorRef.current || loadedFilterKeyRef.current !== filterKey)) return;
    requestInFlightRef.current = loadMore ? "more" : "refresh";
    if (!loadMore) pendingRefreshRef.current = false;
    const controller = new AbortController();
    listControllerRef.current = controller;
    const requestFilterKey = filterKey;
    const isCurrent = () => mountedRef.current && requestFilterKey === currentFilterKeyRef.current;
    if (!loadMore && loadedFilterKeyRef.current !== filterKey) {
      loadedPageCountRef.current = 1;
      nextCursorRef.current = null;
      setNextCursor(null);
      setLoading(true);
    }
    setLoadFailed("");
    if (loadMore) setLoadingMore(true);
    try {
      const incoming = new Map<string, DownloadTask>();
      let cursor = loadMore ? nextCursorRef.current : null;
      const pagesToFetch = loadMore ? 1 : loadedPageCountRef.current;
      let pagesFetched = 0;
      let latestGlobalStat: GlobalStat = null;
      for (let page = 0; page < pagesToFetch; page++) {
        const params = new URLSearchParams();
        if (filter !== "ALL") params.set("status", filter);
        if (categoryFilter !== null) params.set("category", categoryFilter || UNCATEGORIZED_FILTER);
        if (cursor) params.set("cursor", cursor);
        const query = params.toString();
        const data = await api.get<{ tasks: DownloadTask[]; nextCursor: string | null; globalStat: GlobalStat }>(
          `/api/downloads${query ? `?${query}` : ""}`, { signal: controller.signal },
        );
        if (!isCurrent() || controller.signal.aborted) return;
        for (const task of data.tasks) incoming.set(task.id, task);
        cursor = data.nextCursor ?? null;
        latestGlobalStat = data.globalStat ?? null;
        pagesFetched++;
        if (!cursor) break;
      }
      setTasks((current) => {
        if (!loadMore) return [...incoming.values()];
        const merged = new Map(current.map((task) => [task.id, task]));
        for (const [id, task] of incoming) merged.set(id, task);
        return [...merged.values()];
      });
      loadedFilterKeyRef.current = filterKey;
      loadedPageCountRef.current = loadMore ? loadedPageCountRef.current + pagesFetched : pagesFetched;
      nextCursorRef.current = cursor;
      if (!cursor) pendingPageFilterRef.current = null;
      setNextCursor(cursor);
      setGlobalStat(latestGlobalStat);
      setLoadFailed("");
    } catch (error) {
      if (isCurrent() && !controller.signal.aborted) {
        setLoadFailed(getErrorMessage(error, t("downloadsPage.error.loadList")));
      }
    } finally {
      requestInFlightRef.current = null;
      if (isCurrent()) {
        setLoading(false);
        setLoadingMore(false);
      }
      if (mountedRef.current && pendingPageFilterRef.current === currentFilterKeyRef.current) {
        pendingPageFilterRef.current = null;
        void fetchTasksRef.current(true);
      } else if (mountedRef.current && pendingRefreshRef.current) void fetchTasksRef.current();
    }
  }, [t, categoryFilter, filter, filterKey]);

  const fetchTasksRef = useRef(fetchTasks);

  useEffect(() => {
    fetchTasksRef.current = fetchTasks;
  }, [fetchTasks]);

  // A filter or a language asks at once; the sentences of a task are in the page's language.
  const { refresh } = useResourcePolling({ key: `${filterKey}:${locale}`, fetcher: () => fetchTasks(), intervalSeconds: 5 });

  function applyManualRefresh(taskId: string, result: Partial<DownloadTask>) {
    // Discard any list snapshot begun before this PATCH committed.
    if (requestInFlightRef.current) {
      if (requestInFlightRef.current === "more") pendingPageFilterRef.current = currentFilterKeyRef.current;
      listControllerRef.current?.abort();
      pendingRefreshRef.current = true;
    }
    // A refresh can resolve a file name or explicitly withdraw a download
    // link with null. Only fields omitted from the snapshot keep their value.
    setTasks((current) => current.map((task) => task.id === taskId ? { ...task, ...result } : task));
  }

  const filteredTasks = tasks
    .filter((t) => filter === "ALL" || t.status === filter)
    .filter((t) => categoryFilter === null || (t.category ?? "") === categoryFilter);
  return {
    filters, tasks, filteredTasks, globalStat, loading, loadFailed, loadingMore, nextCursor,
    refresh, loadMore: () => fetchTasks(true), applyManualRefresh,
    removeTask: (id: string) => setTasks((current) => current.filter((task) => task.id !== id)),
  };
}

export type DownloadList = ReturnType<typeof useDownloadList>;
