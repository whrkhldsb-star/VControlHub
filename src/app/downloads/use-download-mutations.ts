import { useRef, useState, type MouseEvent } from "react";
import { ApiError } from "@/lib/http/api-client-error";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { useToast } from "@/components/toast-provider";
import { getErrorMessage, type DownloadTask, type ServerOption } from "./downloads-shared";
import type { DownloadList } from "./use-download-list";

export function useDownloadCreation(servers: ServerOption[], refresh: DownloadList["refresh"]) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const [showForm, setShowForm] = useState(false);
  const defaultServer = servers[0];
  const defaultTargetPath = defaultServer?.storagePath || "/";
  const [form, setForm] = useState({
    url: "", serverId: defaultServer?.id ?? "", targetPath: defaultTargetPath,
    fileName: "", category: "", maxSpeedKb: "", batchMode: false, batchText: "",
  });
  const [submitting, setSubmitting] = useState(false);
  // Busy from the first click: a second click in the same frame still sees the old `submitting`.
  const submittingRef = useRef(false);
  // Why the form was not accepted — shown in the form, by its button; a toast is gone while the form is still being read.
  const [formError, setFormError] = useState<string | null>(null);

  const batchLines = form.batchMode
    ? form.batchText.split("\n").map((l) => l.trim()).filter(Boolean)
    : [];
  const hasBatchMagnet = batchLines.some(line => line.startsWith("magnet:?"));
  const batchModeError = new Set(batchLines).size > 1 && hasBatchMagnet
    ? t("downloadsPage.error.magnetBatchNotice")
    : null;

  const handleServerChange = (serverId: string) => {
    const srv = servers.find((s) => s.id === serverId);
    setForm((p) => ({ ...p, serverId, targetPath: srv?.storagePath || "/" }));
  };

  const handleSubmit = async () => {
    setFormError(null);
    if (!form.serverId) {
      setFormError(t("downloadsPage.error.noVps"));
      return;
    }
    if (batchModeError) {
      setFormError(batchModeError);
      return;
    }
    const isBatch = form.batchMode;
    const batchUrls = isBatch ? batchLines : undefined;
    if (isBatch) {
      if (!batchUrls || batchUrls.length === 0) {
        setFormError(t("downloadsPage.error.emptyBatch"));
        return;
      }
    } else if (!form.url.trim()) {
      setFormError(t("downloadsPage.error.emptyUrl"));
      return;
    }
    const trimmedFileName = isBatch ? "" : form.fileName.trim();
    if (trimmedFileName && (trimmedFileName.includes("/") || trimmedFileName.includes("\\") || trimmedFileName.includes(".."))) {
      setFormError(t("downloadsPage.error.invalidFilename"));
      return;
    }
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const destination = servers.find(server => server.id === form.serverId);
      const payload: Record<string, unknown> = {
        url: isBatch ? batchUrls?.[0] ?? "" : form.url,
        serverId: destination?.serverId ?? form.serverId,
        storageNodeId: destination?.storageNodeId, targetPath: form.targetPath,
        fileName: trimmedFileName || undefined, category: form.category || undefined,
        maxSpeedKb: form.maxSpeedKb ? Number(form.maxSpeedKb) : undefined,
        isBatch, batchUrls,
      };
      const result = await api.post<{ count: number }>("/api/downloads", payload);
      addToast("success", isBatch ? t("downloadsPage.success.batchCreated", { count: result?.count ?? new Set(batchUrls).size }) : t("downloadsPage.success.taskCreated"));
      setForm(current => ({ ...current, url: "", fileName: "", category: "", maxSpeedKb: "", batchMode: false, batchText: "" }));
      setShowForm(false);
      void refresh();
    } catch (error) {
      setFormError(getErrorMessage(error, t("downloadsPage.error.taskCreate")));
      if (isBatch && error instanceof ApiError && error.body.code === "DOWNLOAD_DISPATCH_FAILED") {
        const remaining = error.body.remainingUrls;
        const succeeded = error.body.succeededTaskIds;
        if (Array.isArray(remaining) && remaining.every((url) => typeof url === "string")
          && Array.isArray(succeeded) && succeeded.length) {
          setForm((current) => ({ ...current, batchText: remaining.join("\n") }));
          addToast("success", t("downloadsPage.success.batchCreated", { count: succeeded.length }));
          void refresh();
        }
      }
    }
    finally { submittingRef.current = false; setSubmitting(false); }
  };

  return {
    showForm, setShowForm, form, submitting, batchModeError, formError, handleServerChange, handleSubmit,
    onFormChange: (next: typeof form) => {
      setFormError(null);
      setForm(next);
    },
  };
}

export function useDownloadActions({ tasks, refresh, applyManualRefresh, removeTask }: DownloadList) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const [busyActions, setBusyActions] = useState<Record<string, string>>({});
  const busyActionRef = useRef<Set<string>>(new Set());
  const [downloadingIds, setDownloadingIds] = useState<Record<string, boolean>>({});
  const [pendingPurgeTaskId, setPendingPurgeTaskId] = useState<string | null>(null);

  const handleAction = async (taskId: string, action: string) => {
    const busyKey = `${taskId}:${action.startsWith("limit:") ? "limit" : action}`;
    if (busyActionRef.current.has(busyKey)) return;
    busyActionRef.current.add(busyKey);
    setBusyActions((current) => ({ ...current, [busyKey]: action }));
    try {
      if (action === "cancel") {
        await api.delete(`/api/downloads?taskId=${taskId}`);
        addToast("success", t("downloadsPage.success.cancelled") );
        void refresh();
      } else if (action === "purge") {
        await api.delete(`/api/downloads?taskId=${taskId}&purge=1`);
        removeTask(taskId);
        setPendingPurgeTaskId(null);
        addToast("success", t("downloadsPage.success.deleted") );
        void refresh();
      } else if (action === "retry") {
        const task = tasks.find((t) => t.id === taskId);
        if (!task) {
          addToast("error", t("downloadsPage.error.notFound") );
          return;
        }
        const payload: Record<string, unknown> = {
          url: task.url,
          serverId: task.serverId, storageNodeId: task.agentStorageNodeId ?? task.directStorageNodeId ?? task.server.storageNode?.id,
          targetPath: task.targetPath,
          ...(task.fileName ? { fileName: task.fileName } : {}),
          ...(task.category ? { category: task.category } : {}),
          ...(task.maxSpeedKb ? { maxSpeedKb: task.maxSpeedKb } : {}),
        };
        await api.post("/api/downloads", payload);
        addToast("success", t("downloadsPage.success.recreated") );
        void refresh();
      } else if (action.startsWith("limit:")) {
        const maxSpeedKb = Number(action.slice(6));
        await api.patch("/api/downloads", { taskId, maxSpeedKb });
        applyManualRefresh(taskId, { maxSpeedKb });
        addToast("success", t("downloadsPage.success.speedSet", { kb: maxSpeedKb }));
        void refresh();
      } else {
        const result = await api.patch<Partial<DownloadTask>>("/api/downloads", { taskId, action });
        if (action === "refresh" && result?.status) {
          applyManualRefresh(taskId, result);
        } else {
          void refresh();
        }
      }
    } catch (error) {
      addToast("error", getErrorMessage(error, t("downloadsPage.error.taskOp")) );
    } finally {
      busyActionRef.current.delete(busyKey);
      setBusyActions((current) => {
        const next = { ...current };
        delete next[busyKey];
        return next;
      });
    }
  };

  const handleGlobalSpeedLimit = async (kb: number) => {
    try {
      await api.patch("/api/downloads", { globalMaxSpeedKb: kb });
      addToast("success", kb === 0 ? t("downloadsPage.success.globalSpeedCleared") : t("downloadsPage.success.globalSpeedSet", { kb }));
    } catch (error) {
      addToast("error", getErrorMessage(error, t("downloadsPage.error.globalSpeed")) );
    }
  };

  const onRowAction = (taskId: string, action: string) => void handleAction(taskId, action);

  const handleDownloadClick = (taskId: string) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (downloadingIds[taskId]) {
      event.preventDefault();
      return;
    }
    setDownloadingIds((current) => ({ ...current, [taskId]: true }));
    window.setTimeout(() => {
      setDownloadingIds((current) => {
        const next = { ...current };
        delete next[taskId];
        return next;
      });
    }, 4000);
  };

  const pendingPurgeTask = pendingPurgeTaskId ? tasks.find((task) => task.id === pendingPurgeTaskId) : null;
  const pendingPurgeName = pendingPurgeTask?.fileName || pendingPurgeTask?.url || pendingPurgeTaskId || "";
  return {
    busyActions, downloadingIds, handleGlobalSpeedLimit, handleDownloadClick, onRowAction,
    pendingPurgeTaskId, pendingPurgeName, setPendingPurgeTaskId,
  };
}

export type DownloadActions = ReturnType<typeof useDownloadActions>;
