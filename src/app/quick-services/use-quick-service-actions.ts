"use client";

import { operationTaskHref } from "@/lib/ui/deep-links";
import { useCallback, useEffect, useRef, useState } from "react";
import { useToast } from "@/components/toast-provider";
import { csrfFetch } from "@/lib/auth/csrf-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { getErrorMessage } from "@/lib/http/error-message";

export type QuickServiceMessage = {
  type: "ok" | "err";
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

export type ConfigPreviewAction = "install" | "update";

export type ConfigPreviewItem = {
  slug: string;
  name: string;
  defaultPort: number;
  port: number | null;
};

export type ConfigPreview<TItem extends ConfigPreviewItem = ConfigPreviewItem> = {
  action: ConfigPreviewAction;
  item: TItem;
  port: number;
  targetLabel?: string;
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
};

export type UseQuickServiceActionsInput = {
  fetchCatalog: () => Promise<void>;
  fetchSources: () => Promise<void>;
  /** empty = hub-host */
  selectedServerId?: string;
  canReadTasks?: boolean;
};

export type UseQuickServiceActionsResult = {
  actionSlug: string | null;
  syncing: string | null;
  showMessage: (msg: QuickServiceMessage) => void;
  doInstall: (preview: ConfigPreview) => Promise<boolean>;
  doAction: (slug: string, action: string) => Promise<void>;
  doUninstall: (target: UninstallTarget) => Promise<void>;
  doSync: (sourceId?: string) => Promise<void>;
  doToggleSource: (sourceId: string, enabled: boolean) => Promise<void>;
  doDeleteSource: (id: string) => Promise<void>;
  doAddSource: (input: AddSourceInput) => Promise<boolean>;
};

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
 */
export function useQuickServiceActions({
  fetchCatalog,
  fetchSources,
  selectedServerId = "",
  canReadTasks = true,
}: UseQuickServiceActionsInput): UseQuickServiceActionsResult {
  const { t } = useI18n();
  const { addToast } = useToast();
  const [actionSlug, setActionSlug] = useState<string | null>(null);
  const [syncing, setSyncing] = useState<string | null>(null);
  const catalogRefreshTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());

  const scheduleQueuedCatalogRefresh = useCallback(() => {
    for (const timer of catalogRefreshTimersRef.current) clearTimeout(timer);
    catalogRefreshTimersRef.current.clear();
    for (const delay of [1_500, 4_000, 8_000]) {
      const timer = setTimeout(() => {
        catalogRefreshTimersRef.current.delete(timer);
        void fetchCatalog();
      }, delay);
      catalogRefreshTimersRef.current.add(timer);
    }
  }, [fetchCatalog]);

  useEffect(
    () => () => {
      for (const timer of catalogRefreshTimersRef.current) clearTimeout(timer);
      catalogRefreshTimersRef.current.clear();
    },
    [],
  );

  const showMessage = useCallback((msg: QuickServiceMessage) => {
    addToast(msg.type === "ok" ? "success" : "error", msg.text, {
      // A failure carries its reason (a Docker error can be long): time to read it.
      duration: msg.type === "err" ? 10_000 : undefined,
      action: canReadTasks && msg.taskId ? { label: t("qsPage.viewTaskCenter"), href: operationTaskHref(msg.taskId) } : undefined,
    });
  }, [addToast, canReadTasks, t]);

  const doInstall = useCallback(
    async (preview: ConfigPreview) => {
      setActionSlug(preview.item.slug);
      try {
        const data = await csrfFetch<QuickServiceActionResult>(
          "/api/quick-services",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ slug: preview.item.slug, customPort: preview.port, serverId: selectedServerId || null }),
          },
        );
        showMessage({
          type: "ok",
          text: [
            data.taskId
              ? t("qsActions.queued", { name: preview.item.name, taskId: data.taskId })
              : t("qsActions.submitted", { name: preview.item.name }),
            // Where the generated password will be: nothing else on the page says so.
            data.credentialsPending ? t("qsActions.credentialsPending") : null,
          ].filter(Boolean).join(t("common.sentenceSeparator")),
          taskId: data.taskId ?? (data.jobId ? `job:${data.jobId}` : undefined),
        });
        scheduleQueuedCatalogRefresh();
        return true;
      } catch (err) {
        showMessage({
          type: "err",
          text: getErrorMessage(err, t("qsActions.installFailed")),
        });
        return false;
      } finally {
        setActionSlug(null);
      }
    },
    [scheduleQueuedCatalogRefresh, selectedServerId, t, showMessage],
  );

  const doAction = useCallback(
    async (slug: string, action: string) => {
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
        showMessage({
          type: "ok",
          text: actionMessages[action] ?? t("qsActions.opComplete"),
          taskId: data.taskId,
        });
        if (data.queued) scheduleQueuedCatalogRefresh();
        else void fetchCatalog();
      } catch (err) {
        showMessage({
          type: "err",
          text: getErrorMessage(err, t("qsActions.opFailed")),
        });
      } finally {
        setActionSlug(null);
      }
    },
    [fetchCatalog, scheduleQueuedCatalogRefresh, selectedServerId, t, showMessage],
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
        showMessage({
          type: "ok",
          text: data.queued
            ? target.deleteVolumes
              ? t("qsActions.uninstallAndDeleteQueued", { task: taskLabel })
              : t("qsActions.uninstallKeepQueued", { task: taskLabel })
            : target.deleteVolumes
              ? t("qsActions.uninstallAndDeleteDone")
              : t("qsActions.uninstallKeepDone"),
          taskId: data.taskId,
        });
        if (data.queued) scheduleQueuedCatalogRefresh();
        else void fetchCatalog();
      } catch (err) {
        showMessage({
          type: "err",
          text: getErrorMessage(err, t("qsActions.uninstallFailed")),
        });
      } finally {
        setActionSlug(null);
      }
    },
    [fetchCatalog, scheduleQueuedCatalogRefresh, selectedServerId, t, showMessage],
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
