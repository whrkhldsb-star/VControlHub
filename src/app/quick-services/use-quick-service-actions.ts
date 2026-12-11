"use client";

import { operationTaskHref } from "@/lib/ui/deep-links";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useToast } from "@/components/toast-provider";
import { csrfFetch } from "@/lib/auth/csrf-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { getErrorMessage } from "@/lib/http/error-message";
import { ApiError } from "@/lib/http/api-client-error";
import type { JobStateDenial } from "./actions";

export type QuickServiceMessage = {
  /** "info" is neutral: a queued job has not done anything yet, so it is not a green success. */
  type: "ok" | "err" | "info";
  text: string;
  taskId?: string | null;
};

export type QuickServiceActionResult = {
  success?: boolean;
  queued?: boolean;
  jobId?: string;
  taskId?: string;
  message?: string;
  status?: string;
  updated?: boolean;
  /** The install's generated sign-in details will arrive as a reveal link in the notifications. */
  credentialsPending?: boolean;
  health?: string | null;
  logTail?: string | null;
};

/** Where a queued lifecycle job stands (the page's server action answers with these). */
export type QuickServiceJobStateLike = {
  id: string;
  status: "pending" | "running" | "completed" | "failed" | "cancelled";
  action: string | null;
  slug: string | null;
  error: string | null;
};

/** A job this page queued and follows until it finishes. */
export type QuickServiceTrackedJob = {
  jobId: string;
  taskId: string;
  slug: string;
  name: string;
  action: string;
  /** "" = hub host */
  serverId: string;
  since: number;
  status: "pending" | "running";
};

export type ConfigPreviewAction = "install" | "update";

export type ConfigPreviewItem = {
  slug: string;
  revision?: string;
  name: string;
  defaultPort: number;
  port: number | null;
};

export type ConfigPreview<TItem extends ConfigPreviewItem = ConfigPreviewItem> = {
  action: ConfigPreviewAction;
  item: TItem;
  port: number;
  targetLabel?: string;
  reviewChanged?: boolean;
};

export type AddSourceInput = {
  name: string;
  displayName: string;
  url: string;
  type: "json" | "github" | "linuxserver";
};

export type UninstallTarget = {
  slug: string;
  deleteVolumes: boolean;
  /** What the card calls the app, for the message when the job ends. */
  name?: string;
};

export type UseQuickServiceActionsInput = {
  fetchCatalog: () => Promise<unknown>;
  fetchSources: () => Promise<void>;
  /** empty = hub-host */
  selectedServerId?: string;
  canReadTasks?: boolean;
  /**
   * Reads where queued jobs stand (the page passes its server action). Without it a queued job is followed by
   * catalog refreshes alone, for a short while.
   */
  fetchJobStates?: (jobIds: string[]) => Promise<QuickServiceJobStateLike[] | JobStateDenial>;
};

export type UseQuickServiceActionsResult = {
  actionSlug: string | null;
  syncing: string | null;
  /** Queued jobs of the selected target that have not finished yet. */
  pendingJobs: QuickServiceTrackedJob[];
  /** Whether the app has a request in flight or a queued job that has not finished, on the selected target. */
  isBusy: (slug: string) => boolean;
  showMessage: (msg: QuickServiceMessage) => void;
  doInstall: (preview: ConfigPreview) => Promise<boolean | "reviewChanged">;
  doAction: (slug: string, action: string, name?: string) => Promise<void>;
  doUninstall: (target: UninstallTarget) => Promise<void>;
  doSync: (sourceId?: string) => Promise<void>;
  doToggleSource: (sourceId: string, enabled: boolean) => Promise<void>;
  doDeleteSource: (id: string) => Promise<void>;
  doAddSource: (input: AddSourceInput) => Promise<boolean>;
};

/** First look soon after queueing; then every few seconds while the page is in view. */
const JOB_POLL_FIRST_MS = 1_500;
const JOB_POLL_INTERVAL_MS = 3_000;
const JOB_POLL_HIDDEN_MS = 10_000;
/** A job is followed this long at most (an install pulling a large image takes minutes, not hours). */
export const JOB_TRACK_MAX_MS = 15 * 60_000;
/** Without a job reader the catalog alone can say little: refresh it a few times, then stop. */
const JOB_TRACK_FALLBACK_MS = 30_000;

/** The task id of a queued job as the API answered it. */
function queuedJob(data: QuickServiceActionResult): { jobId: string; taskId: string } | null {
  const jobId = data.jobId ?? (data.taskId?.startsWith("job:") ? data.taskId.slice(4) : undefined);
  if (!data.queued || !jobId) return null;
  return { jobId, taskId: data.taskId ?? `job:${jobId}` };
}

/**
 * Action handlers + transient UI state for the Quick Services page.
 *
 * Centralises the install / lifecycle / source CRUD flow that previously
 * lived inline in quick-services-client.tsx. The component still owns
 * catalog data, form state and dialog state; this hook owns everything
 * that talks to `/api/quick-services` and `/api/app-sources` and the
 * "current action in flight" indicators (`actionSlug`, `syncing`).
 *
 * Results are said in a toast (`showMessage`). They used to be a notice at
 * the top of the page that went away after four seconds: with the cards and
 * the sources tab further down, a failed stop, update or uninstall — and its
 * reason — never came into view.
 *
 * A queued job is followed until it finishes (`pendingJobs`): the catalog used to be refreshed 1.5, 4 and 8
 * seconds after queueing and never again, so a job the worker picked up later left the card as it was, and a
 * failed install went back to "available" without a word. The card stays busy meanwhile, and the end of the
 * job is said — a failure with its reason and a link to the task.
 */
export function useQuickServiceActions({
  fetchCatalog,
  fetchSources,
  selectedServerId = "",
  canReadTasks = true,
  fetchJobStates,
}: UseQuickServiceActionsInput): UseQuickServiceActionsResult {
  const { t } = useI18n();
  const { addToast } = useToast();
  const [actionSlug, setActionSlug] = useState<string | null>(null);
  const [syncing, setSyncing] = useState<string | null>(null);
  const [trackedJobs, setTrackedJobs] = useState<QuickServiceTrackedJob[]>([]);
  const trackedRef = useRef(new Map<string, QuickServiceTrackedJob>());
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollingRef = useRef(false);
  const pollFailuresRef = useRef(0);
  const mountedRef = useRef(true);
  // The poll outlives renders: it reads the latest catalog loader (it changes with the target) and reader.
  const fetchCatalogRef = useRef(fetchCatalog);
  const fetchJobStatesRef = useRef(fetchJobStates);
  useEffect(() => {
    fetchCatalogRef.current = fetchCatalog;
    fetchJobStatesRef.current = fetchJobStates;
  }, [fetchCatalog, fetchJobStates]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    };
  }, []);

  const showMessage = useCallback((msg: QuickServiceMessage) => {
    addToast(msg.type === "ok" ? "success" : msg.type === "info" ? "info" : "error", msg.text, {
      // A failure carries its reason (a Docker error can be long): time to read it.
      duration: msg.type === "err" ? 10_000 : undefined,
      action: canReadTasks && msg.taskId ? { label: t("qsPage.viewTaskCenter"), href: operationTaskHref(msg.taskId) } : undefined,
    });
  }, [addToast, canReadTasks, t]);

  const actionLabel = useCallback((action: string) => {
    const key = `qsActions.jobAction.${action}`;
    const label = t(key);
    return label === key ? t("qsActions.jobAction.other") : label;
  }, [t]);

  const syncTracked = useCallback(() => {
    if (mountedRef.current) setTrackedJobs([...trackedRef.current.values()]);
  }, []);

  // The poll and its scheduler call each other: the scheduler goes through a ref.
  const schedulePollRef = useRef<(delay: number) => void>(() => {});

  const pollJobs = useCallback(async () => {
    pollTimerRef.current = null;
    if (pollingRef.current || !mountedRef.current) return;
    const now = Date.now();
    const reader = fetchJobStatesRef.current;
    const limit = reader ? JOB_TRACK_MAX_MS : JOB_TRACK_FALLBACK_MS;
    let refresh = false;
    for (const job of [...trackedRef.current.values()]) {
      if (now - job.since <= limit) continue;
      trackedRef.current.delete(job.jobId);
      refresh = true;
      // Only a job a reader was following ran out of time: without one, nothing was said about its end anyway.
      if (reader) showMessage({ type: "info", text: t("qsActions.jobStillRunning", { name: job.name, action: actionLabel(job.action) }), taskId: job.taskId });
    }
    const remaining = [...trackedRef.current.values()];
    if (remaining.length > 0) {
      if (!reader) {
        refresh = true;
      } else {
        pollingRef.current = true;
        let states: QuickServiceJobStateLike[] | JobStateDenial | null = null;
        try {
          states = await reader(remaining.map((job) => job.jobId));
          pollFailuresRef.current = 0;
        } catch (err) {
          if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
            states = { accessDenied: true, status: err.status };
          } else {
            pollFailuresRef.current = Math.min(pollFailuresRef.current + 1, 4);
          }
        } finally {
          pollingRef.current = false;
        }
        if (!mountedRef.current) return;
        if (states && !Array.isArray(states)) {
          trackedRef.current.clear();
          syncTracked();
          showMessage({ type: "err", text: t("qsActions.jobAccessChanged") });
          return;
        }
        if (states) {
          const byId = new Map(states.map((state) => [state.id, state]));
          for (const job of remaining) {
            const state = byId.get(job.jobId);
            if (!state) {
              // Not a job this account may follow (any more): stop asking.
              trackedRef.current.delete(job.jobId);
              refresh = true;
              continue;
            }
            if (state.status === "pending" || state.status === "running") {
              if (state.status !== job.status) {
                trackedRef.current.set(job.jobId, { ...job, status: state.status });
                // The worker took it: the card may have moved to "installing".
                refresh = true;
              }
              continue;
            }
            trackedRef.current.delete(job.jobId);
            refresh = true;
            const vars = { name: job.name, action: actionLabel(job.action) };
            if (state.status === "completed") {
              showMessage({ type: "ok", text: t("qsActions.jobDone", vars), taskId: job.taskId });
            } else {
              showMessage({
                type: "err",
                text: state.error
                  ? t("qsActions.jobFailedWithReason", { ...vars, reason: state.error })
                  : t(state.status === "cancelled" ? "qsActions.jobCancelled" : "qsActions.jobFailed", vars),
                taskId: job.taskId,
              });
            }
          }
        }
      }
    }
    syncTracked();
    if (refresh) void fetchCatalogRef.current();
    if (trackedRef.current.size > 0) {
      const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
      schedulePollRef.current(Math.max(hidden ? JOB_POLL_HIDDEN_MS : 0, JOB_POLL_INTERVAL_MS * 2 ** pollFailuresRef.current));
    }
  }, [actionLabel, showMessage, syncTracked, t]);

  useEffect(() => {
    schedulePollRef.current = (delay: number) => {
      if (!mountedRef.current) return;
      if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
      pollTimerRef.current = setTimeout(() => { void pollJobs(); }, delay);
    };
  }, [pollJobs]);

  const trackJob = useCallback((data: QuickServiceActionResult, slug: string, name: string, action: string) => {
    const queued = queuedJob(data);
    if (!queued) return false;
    const existing = trackedRef.current.get(queued.jobId);
    trackedRef.current.set(queued.jobId, {
      jobId: queued.jobId,
      taskId: queued.taskId,
      slug,
      name,
      action,
      serverId: selectedServerId,
      since: existing?.since ?? Date.now(),
      status: data.status === "RUNNING" ? "running" : "pending",
    });
    syncTracked();
    schedulePollRef.current(JOB_POLL_FIRST_MS);
    return true;
  }, [selectedServerId, syncTracked]);

  const pendingJobs = useMemo(
    () => trackedJobs.filter((job) => job.serverId === selectedServerId),
    [trackedJobs, selectedServerId],
  );
  const isBusy = useCallback(
    (slug: string) => actionSlug === slug || pendingJobs.some((job) => job.slug === slug),
    [actionSlug, pendingJobs],
  );

  const doInstall = useCallback(
    async (preview: ConfigPreview) => {
      setActionSlug(preview.item.slug);
      try {
        const data = await csrfFetch<QuickServiceActionResult>(
          "/api/quick-services",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ slug: preview.item.slug, revision: preview.item.revision, customPort: preview.port, serverId: selectedServerId || null }),
          },
        );
        const tracked = trackJob(data, preview.item.slug, preview.item.name, "install");
        showMessage({
          // Queued is not done: neutral until the job says how it ended.
          type: tracked || data.queued ? "info" : "ok",
          text: [
            data.taskId
              ? t("qsActions.queued", { name: preview.item.name, taskId: data.taskId })
              : t("qsActions.submitted", { name: preview.item.name }),
            // Where the generated password will be: nothing else on the page says so.
            data.credentialsPending ? t("qsActions.credentialsPending") : null,
          ].filter(Boolean).join(t("common.sentenceSeparator")),
          taskId: data.taskId ?? (data.jobId ? `job:${data.jobId}` : undefined),
        });
        if (!tracked) void fetchCatalog();
        return true;
      } catch (err) {
        if (err instanceof ApiError && err.status === 409 && err.body.reviewChanged === true) {
          showMessage({ type: "err", text: t("qsPage.reviewChanged") });
          return "reviewChanged" as const;
        }
        showMessage({
          type: "err",
          text: getErrorMessage(err, t("qsActions.installFailed")),
        });
        return false;
      } finally {
        setActionSlug(null);
      }
    },
    [fetchCatalog, trackJob, selectedServerId, t, showMessage],
  );

  const doAction = useCallback(
    async (slug: string, action: string, name?: string) => {
      setActionSlug(slug);
      try {
        const data = await csrfFetch<QuickServiceActionResult>(
          `/api/quick-services/${encodeURIComponent(slug)}`,
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action, serverId: selectedServerId || null }),
          },
        );
        const updateDetails = [
          data.health ? t("qsActions.healthDetail", { health: data.health }) : null,
          data.logTail
            ? t("qsActions.logTailDetail", { tail: data.logTail.split("\n").slice(-2).join(" / ") })
            : null,
        ]
          .filter(Boolean)
          .join(t("common.sentenceSeparator"));
        const queuedSuffix = data.taskId ? t("qsActions.taskSuffix", { id: data.taskId }) : "";
        const actionMessages: Record<string, string> = data.queued
          ? {
              start: t("qsActions.queuedStart", { task: queuedSuffix }),
              stop: t("qsActions.queuedStop", { task: queuedSuffix }),
              sync: t("qsActions.queuedSync", { task: queuedSuffix }),
              update: t("qsActions.queuedUpdate", { task: queuedSuffix }),
              reset_credentials: t("qsActions.queuedResetCredentials", { task: queuedSuffix }),
            }
          : {
              start: t("qsActions.started"),
              stop: t("qsActions.stopped"),
              sync:
                data.status === "running"
                  ? t("qsActions.syncRunning")
                  : t("qsActions.syncStopped"),
              update: updateDetails
                ? t("qsActions.updateDetails", { details: updateDetails })
                : t("qsActions.updateSimple"),
            };
        const tracked = data.queued ? trackJob(data, slug, name ?? slug, action) : false;
        showMessage({
          type: data.queued ? "info" : "ok",
          text: actionMessages[action] ?? t("qsActions.opComplete"),
          taskId: data.taskId,
        });
        if (!tracked) void fetchCatalog();
      } catch (err) {
        showMessage({
          type: "err",
          text: getErrorMessage(err, t("qsActions.opFailed")),
        });
      } finally {
        setActionSlug(null);
      }
    },
    [fetchCatalog, trackJob, selectedServerId, t, showMessage],
  );

  const doUninstall = useCallback(
    async (target: UninstallTarget) => {
      setActionSlug(target.slug);
      try {
        const data = await csrfFetch<QuickServiceActionResult>(
          `/api/quick-services/${encodeURIComponent(target.slug)}`,
          {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ deleteVolumes: target.deleteVolumes, serverId: selectedServerId || null }),
          },
        );
        const taskLabel = data.taskId ? t("qsActions.taskSuffix", { id: data.taskId }) : "";
        const tracked = data.queued ? trackJob(data, target.slug, target.name ?? target.slug, "uninstall") : false;
        showMessage({
          type: data.queued ? "info" : "ok",
          text: data.queued
            ? target.deleteVolumes
              ? t("qsActions.uninstallAndDeleteQueued", { task: taskLabel })
              : t("qsActions.uninstallKeepQueued", { task: taskLabel })
            : target.deleteVolumes
              ? t("qsActions.uninstallAndDeleteDone")
              : t("qsActions.uninstallKeepDone"),
          taskId: data.taskId,
        });
        if (!tracked) void fetchCatalog();
      } catch (err) {
        showMessage({
          type: "err",
          text: getErrorMessage(err, t("qsActions.uninstallFailed")),
        });
      } finally {
        setActionSlug(null);
      }
    },
    [fetchCatalog, trackJob, selectedServerId, t, showMessage],
  );

  const doSync = useCallback(
    async (sourceId?: string) => {
      setSyncing(sourceId ?? "all");
      try {
        await csrfFetch("/api/app-sources", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "sync", sourceId }),
        });
        showMessage({ type: "ok", text: t("qsActions.syncDone") });
        await fetchSources();
        await fetchCatalog();
      } catch (err) {
        showMessage({
          type: "err",
          text: getErrorMessage(err, t("qsActions.syncFailed")),
        });
      } finally {
        setSyncing(null);
      }
    },
    [fetchCatalog, fetchSources, t, showMessage],
  );

  const doToggleSource = useCallback(
    async (sourceId: string, enabled: boolean) => {
      try {
        await csrfFetch("/api/app-sources", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "toggle", sourceId, enabled }),
        });
        fetchSources();
        // Both ways: re-enabling a synced source brings its apps back to the
        // catalog (only disabling used to refresh it, so they stayed hidden).
        fetchCatalog();
      } catch (err) {
        showMessage({ type: "err", text: getErrorMessage(err, t("qsActions.opFailed")) });
      }
    },
    [fetchCatalog, fetchSources, t, showMessage],
  );

  const doDeleteSource = useCallback(
    async (id: string) => {
      try {
        await csrfFetch(`/api/app-sources?sourceId=${encodeURIComponent(id)}`, { method: "DELETE" });
        showMessage({ type: "ok", text: t("qsActions.sourceDeleted") });
        await fetchSources();
        await fetchCatalog();
      } catch (err) {
        showMessage({
          type: "err",
          text: getErrorMessage(err, t("qsActions.deleteFailed")),
        });
      }
    },
    [fetchCatalog, fetchSources, t, showMessage],
  );

  const doAddSource = useCallback(
    async (input: AddSourceInput) => {
      if (!input.name.trim() || !input.displayName.trim() || !input.url.trim()) {
        showMessage({ type: "err", text: t("qsActions.addSourceEmpty") });
        return false;
      }
      try {
        await csrfFetch("/api/app-sources", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: input.name.trim(),
            displayName: input.displayName.trim(),
            url: input.url.trim(),
            type: input.type,
          }),
        });
        showMessage({ type: "ok", text: t("qsActions.addSourceDone") });
        await fetchSources();
        return true;
      } catch (err) {
        showMessage({
          type: "err",
          text: getErrorMessage(err, t("qsActions.addSourceFailed")),
        });
        return false;
      }
    },
    [fetchSources, t, showMessage],
  );

  return {
    actionSlug,
    syncing,
    pendingJobs,
    isBusy,
    showMessage,
    doInstall,
    doAction,
    doUninstall,
    doSync,
    doToggleSource,
    doDeleteSource,
    doAddSource,
  };
}
