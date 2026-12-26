"use client";

import { operationTaskHref } from "@/lib/ui/deep-links";
import { useRouter } from "next/navigation";
import { useCallback, useMemo, useRef, useState } from "react";
import { abortableDelay } from "@/components/storage/rate-limit-retry";
import { useToast } from "@/components/toast-provider";
import { api } from "@/lib/http/api-client";
import { labelOr } from "@/lib/i18n/core";
import { useI18n } from "@/lib/i18n/use-locale";
import { getErrorMessage } from "@/lib/http/error-message";
import { ApiError } from "@/lib/http/api-client-error";
import { useResourcePolling } from "@/lib/http/use-resource-polling";
import type { QuickServiceJobState } from "@/lib/quick-service/job-status-query";
import { jobStateDenial, type JobStateDenial } from "./job-states";

import type {
  AddSourceInput, ConfigPreview, QuickServiceActionResult, QuickServiceMessage,
  QuickServiceTrackedJob, UninstallTarget, UseQuickServiceActionsInput, UseQuickServiceActionsResult,
} from "./quick-service-action-types";
export type {
  AddSourceInput, ConfigPreview, ConfigPreviewAction, ConfigPreviewItem, QuickServiceActionResult,
  QuickServiceMessage, QuickServiceTrackedJob, UninstallTarget, UseQuickServiceActionsInput, UseQuickServiceActionsResult,
} from "./quick-service-action-types";

/** First look soon after queueing; then every few seconds while the page is in view. */
const JOB_POLL_FIRST_MS = 1_500;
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

function useServiceJobs(
  { fetchCatalog, selectedServerId = "", fetchJobStates }: UseQuickServiceActionsInput,
  showMessage: UseQuickServiceActionsResult["showMessage"],
) {
  const { t } = useI18n();
  const router = useRouter();
  const [trackedJobs, setTrackedJobs] = useState<QuickServiceTrackedJob[]>([]);
  const trackedRef = useRef(new Map<string, QuickServiceTrackedJob>());

  const actionLabel = useCallback((action: string) => labelOr(t, `qsActions.jobAction.${action}`, t("qsActions.jobAction.other")), [t]);

  const syncTracked = useCallback(() => {
    setTrackedJobs([...trackedRef.current.values()]);
  }, []);

  const trackLimit = fetchJobStates ? JOB_TRACK_MAX_MS : JOB_TRACK_FALLBACK_MS;
  const pollJobs = useCallback(async (signal: AbortSignal) => {
    const first = trackedRef.current.values().next().value;
    if (first) {
      const delay = first.since + JOB_POLL_FIRST_MS - Date.now();
      if (delay > 0) await abortableDelay(delay, signal);
    }
    const cutoff = Date.now() - trackLimit;
    const jobs = [...trackedRef.current.values()];
    // The query batches all ids. An omitted id in a successful response means lost access.
    const ids = jobs.filter(job => job.since >= cutoff).map(job => job.jobId);
    const states = fetchJobStates && ids.length ? await fetchJobStates(ids, signal) : null;
    return { jobs, cutoff, states };
  }, [fetchJobStates, trackLimit]);

  function settleJobs(jobs: QuickServiceTrackedJob[], cutoff: number, states: QuickServiceJobState[] | JobStateDenial | null) {
    if (states && !Array.isArray(states)) {
      trackedRef.current.clear();
      syncTracked();
      showMessage({ type: "err", text: t("qsActions.jobAccessChanged") });
      if (states.status === 409) {
        router.refresh();
        void fetchCatalog();
      }
      return;
    }
    const byId = states && new Map(states.map(state => [state.id, state]));
    let changed = false;
    for (const job of jobs) {
      // A submission can add or replace a job while the status read is in flight.
      if (trackedRef.current.get(job.jobId) !== job) continue;
      if (job.since < cutoff) {
        trackedRef.current.delete(job.jobId);
        changed = true;
        if (fetchJobStates) showMessage({ type: "info", text: t("qsActions.jobStillRunning", { name: job.name, action: actionLabel(job.action) }), taskId: job.taskId });
        continue;
      }
      if (!byId) continue;
      const state = byId.get(job.jobId);
      if (state?.status === "pending" || state?.status === "running") {
        if (state.status !== job.status) {
          trackedRef.current.set(job.jobId, { ...job, status: state.status });
          changed = true;
        }
        continue;
      }
      trackedRef.current.delete(job.jobId);
      changed = true;
      if (!state) continue;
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
    if (changed) syncTracked();
    if (changed || (!fetchJobStates && jobs.length)) void fetchCatalog();
  }

  useResourcePolling({
    key: "jobs",
    fetcher: pollJobs,
    enabled: trackedJobs.length > 0,
    intervalSeconds: 3,
    maxBackoffSeconds: 48,
    onSuccess: ({ jobs, cutoff, states }) => settleJobs(jobs, cutoff, states),
    onError: error => {
      settleJobs([...trackedRef.current.values()], Date.now() - trackLimit, jobStateDenial(error));
    },
  });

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
    return true;
  }, [selectedServerId, syncTracked]);

  const pendingJobs = useMemo(
    () => trackedJobs.filter((job) => job.serverId === selectedServerId),
    [trackedJobs, selectedServerId],
  );

  return { trackJob, pendingJobs };
}

function useSourceActions(
  { fetchCatalog, fetchSources }: UseQuickServiceActionsInput,
  showMessage: UseQuickServiceActionsResult["showMessage"],
) {
  const { t } = useI18n();
  const [syncing, setSyncing] = useState<string | null>(null);

  const doSync = useCallback(
    async (sourceId?: string) => {
      setSyncing(sourceId ?? "all");
      try {
        type Receipt = { synced: number; errors: number };
        const data = await api.patch<{ result?: Receipt; results?: Receipt[] }>("/api/app-sources", { action: "sync", sourceId });
        const receipts = data.result ? [data.result] : data.results ?? [];
        const errors = receipts.reduce((sum, row) => sum + row.errors, 0);
        const synced = receipts.reduce((sum, row) => sum + row.synced, 0);
        if (errors || !receipts.length) {
          const partial = synced > 0 || receipts.some(row => row.errors === 0);
          showMessage({ type: "err", text: partial ? t("qsActions.syncPartial", { synced, errors }) : t("qsActions.syncFailed") });
        } else {
          showMessage({ type: "ok", text: t("qsActions.syncDone") });
        }
        await fetchSources();
        await fetchCatalog();
      } catch (err) {
        void fetchSources();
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
        await api.patch("/api/app-sources", { action: "toggle", sourceId, enabled });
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
        await api.delete(`/api/app-sources?sourceId=${encodeURIComponent(id)}`);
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
        await api.post("/api/app-sources", {
          name: input.name.trim(),
          displayName: input.displayName.trim(),
          url: input.url.trim(),
          type: input.type,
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

  return { syncing, doSync, doToggleSource, doDeleteSource, doAddSource };
}

/**
 * Action handlers + transient UI state for the Quick Services page.
 *
 * Centralises the install / lifecycle / source CRUD flow that previously
 * lived inline in quick-services-client.tsx. The component still owns
 * catalog data, form state and dialog state; this hook owns everything
 * that talks to `/api/quick-services` and `/api/app-sources` and the
 * "current action in flight" indicators (`isBusy`, `syncing`).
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
export function useQuickServiceActions(input: UseQuickServiceActionsInput): UseQuickServiceActionsResult {
  const { fetchCatalog, selectedServerId = "", canReadTasks = true } = input;
  const { t } = useI18n();
  const { addToast } = useToast();
  const [busySlugs, setBusySlugs] = useState<string[]>([]);
  const busyRef = useRef(new Set<string>());

  const showMessage = useCallback((msg: QuickServiceMessage) => {
    addToast(msg.type === "ok" ? "success" : msg.type === "info" ? "info" : "error", msg.text, {
      // A failure carries its reason (a Docker error can be long): time to read it.
      duration: msg.type === "err" ? 10_000 : undefined,
      action: canReadTasks && msg.taskId ? { label: t("qsPage.viewTaskCenter"), href: operationTaskHref(msg.taskId) } : undefined,
    });
  }, [addToast, canReadTasks, t]);

  const { trackJob, pendingJobs } = useServiceJobs(input, showMessage);
  const sources = useSourceActions(input, showMessage);
  const isBusy = useCallback(
    (slug: string) => busySlugs.includes(slug) || pendingJobs.some((job) => job.slug === slug),
    [busySlugs, pendingJobs],
  );

  /** One action at a time on a service; what runs on another goes on beside it. Undefined when it was refused or failed. */
  const runOn = useCallback(async <T>(slug: string, failure: string, action: () => Promise<T>): Promise<T | undefined> => {
    if (busyRef.current.has(slug)) return undefined;
    busyRef.current.add(slug);
    setBusySlugs([...busyRef.current]);
    try {
      return await action();
    } catch (err) {
      showMessage({ type: "err", text: getErrorMessage(err, failure) });
      return undefined;
    } finally {
      busyRef.current.delete(slug);
      setBusySlugs([...busyRef.current]);
    }
  }, [showMessage]);

  const doInstall = useCallback(
    async (preview: ConfigPreview) => {
      const done = await runOn(preview.item.slug, t("qsActions.installFailed"), async () => {
        const data = await api.post<QuickServiceActionResult>(
          "/api/quick-services",
          { slug: preview.item.slug, revision: preview.item.revision, customPort: preview.port, serverId: selectedServerId || null },
        ).catch((err: unknown) => {
          if (err instanceof ApiError && err.status === 409 && err.body.reviewChanged === true) return null;
          throw err;
        });
        if (!data) {
          showMessage({ type: "err", text: t("qsPage.reviewChanged") });
          return "reviewChanged" as const;
        }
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
      });
      return done ?? false;
    },
    [fetchCatalog, trackJob, selectedServerId, t, showMessage, runOn],
  );

  const doAction = useCallback(
    async (slug: string, action: string, name?: string) => {
      await runOn(slug, t("qsActions.opFailed"), async () => {
        const data = await api.patch<QuickServiceActionResult>(
          `/api/quick-services/${encodeURIComponent(slug)}`,
          { action, serverId: selectedServerId || null },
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
      });
    },
    [fetchCatalog, trackJob, selectedServerId, t, showMessage, runOn],
  );

  const doUninstall = useCallback(
    async (target: UninstallTarget) => {
      await runOn(target.slug, t("qsActions.uninstallFailed"), async () => {
        const data = await api.delete<QuickServiceActionResult>(
          `/api/quick-services/${encodeURIComponent(target.slug)}`,
          { body: JSON.stringify({ deleteVolumes: target.deleteVolumes, serverId: selectedServerId || null }) },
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
      });
    },
    [fetchCatalog, trackJob, selectedServerId, t, showMessage, runOn],
  );

  return {
    ...sources,
    pendingJobs,
    isBusy,
    showMessage,
    doInstall,
    doAction,
    doUninstall,
  };
}
