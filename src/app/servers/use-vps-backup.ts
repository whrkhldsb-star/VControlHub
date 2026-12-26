"use client";

import { useState } from "react";

import { useApiResource } from "@/lib/hooks/use-api-resource";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { useVisibilityInterval } from "@/lib/hooks/use-visibility-interval";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { useDetailsUnsavedGuard } from "./server-details-unsaved";
import {
  emptyScheduleForm,
  scheduleFormFrom,
  splitPaths,
  type BackupRecord,
  type BackupSchedule,
  type DeleteTarget,
  type ScheduleForm,
} from "./vps-backup-schedule-form";

type RecordPage = { records: BackupRecord[]; canDownload: boolean; hasMore: boolean };

function useBackupHistory(serverId: string) {
  const { t } = useI18n();
  const [page, setPage] = useState(1);
  const [recordId, setRecordId] = useState<string | null>(null);
  const base = `/api/servers/${serverId}/vps-backup`;
  const query = recordId ? "?recordId=" + encodeURIComponent(recordId) : page > 1 ? "?page=" + page : "";
  const schedules = useApiResource({
    key: base,
    fetcher: signal => api.get<{ schedules: BackupSchedule[] }>(base + "/schedules", { signal }),
    errorFallback: t("vpsBackup.error.unknown"),
  });
  const history = useApiResource({
    key: base + query,
    fetcher: signal => api.get<RecordPage>(base + "/records" + query, { signal }),
    errorFallback: t("vpsBackup.error.unknown"),
  });
  const records = history.data?.records ?? [];
  const fetchAll = () => Promise.all([schedules.reload(), history.reload()]);
  const hasInFlight = records.some(record => record.status === "PENDING" || record.status === "RUNNING");
  useVisibilityInterval(() => {
    if (!schedules.loading && !history.loading) void fetchAll();
  }, hasInFlight ? 5000 : null);

  // A trigger or retry creates a new record at the front of the list.
  const showLatest = () => {
    if (!recordId && page === 1) return fetchAll();
    setRecordId(null);
    setPage(1);
    return schedules.reload();
  };
  return {
    schedules: schedules.data?.schedules ?? [], records,
    canDownload: history.data?.canDownload === true, hasMore: history.data?.hasMore === true,
    loading: schedules.loading && !schedules.data, recordsLoading: history.loading && !history.data,
    readError: schedules.error ?? history.error, fetchAll, showLatest, page, setPage, recordId, setRecordId,
  };
}

/** A server's VPS backup schedules and records, and what can be done with them from its page. */
export function useVpsBackup(serverId: string) {
  const { t } = useI18n();
  const { showLatest, ...history } = useBackupHistory(serverId);
  const { page, setPage, records, recordId, setRecordId, fetchAll } = history;
  const [writeError, setWriteError] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [manualPaths, setManualPaths] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget>(null);
  const [editing, setEditing] = useState<BackupSchedule | null>(null);
  const [editForm, setEditForm] = useState<ScheduleForm>(emptyScheduleForm);
  const [createForm, setCreateForm] = useState<ScheduleForm>(emptyScheduleForm);
  const createDirty = showCreate && JSON.stringify(createForm) !== JSON.stringify(emptyScheduleForm());
  // A poll may return changed schedule values while this draft is open. Compare it with the original snapshot.
  const editDirty = editing !== null && JSON.stringify(editForm) !== JSON.stringify(scheduleFormFrom(editing));
  // An externally removed schedule must not strand a hidden draft or lock every other edit button.
  const schedules = editing && !history.schedules.some(schedule => schedule.id === editing.id)
    ? [editing, ...history.schedules] : history.schedules;
  const { confirmLocalDiscard, discardDialog } = useDetailsUnsavedGuard(createDirty || editDirty);
  const startEdit = (schedule: BackupSchedule) => {
    setEditing(schedule);
    setEditForm(scheduleFormFrom(schedule));
  };
  const cancelEdit = () => confirmLocalDiscard(editDirty, () => setEditing(null));
  const cancelCreate = () => confirmLocalDiscard(createDirty, () => {
    setShowCreate(false);
    setCreateForm(emptyScheduleForm());
  });

  // Each kind of action has its own busy state; mutation failures stay independent of read polling.
  const triggerAction = useAsyncAction();
  const retryAction = useAsyncAction();
  const createAction = useAsyncAction();
  const saveAction = useAsyncAction();
  const start = <R,>(action: ReturnType<typeof useAsyncAction>, key: string, work: () => Promise<R>, fallback: string) => {
    setWriteError(null);
    return action.run(key, work, { fallback, onError: setWriteError });
  };

  const handleTrigger = (backupType: string) => start(triggerAction, backupType, async () => {
    await api.post(`/api/servers/${serverId}/vps-backup/records`, {
      backupType,
      ...(backupType === "custom" ? { paths: splitPaths(manualPaths) } : {}),
    });
    await showLatest();
  }, t("vpsBackup.error.trigger"));

  const handleRetry = (recordId: string) => start(retryAction, recordId, async () => {
    await api.post(`/api/servers/${serverId}/vps-backup/records/${recordId}/retry`);
    await showLatest();
  }, t("vpsBackup.error.trigger"));

  const handleCreate = () => start(createAction, "create", async () => {
    await api.post(`/api/servers/${serverId}/vps-backup/schedules`, {
      name: createForm.name,
      cronExpression: createForm.cronExpression,
      backupType: createForm.backupType,
      paths: createForm.backupType === "custom" ? splitPaths(createForm.paths) : undefined,
      retentionDays: createForm.retentionDays ? Number(createForm.retentionDays) : undefined,
    });
    setShowCreate(false);
    setCreateForm(emptyScheduleForm());
    await fetchAll();
  }, t("vpsBackup.error.create"));

  const updateSchedule = (scheduleId: string, payload: Record<string, unknown>) =>
    start(saveAction, scheduleId, async () => {
      await api.patch(`/api/servers/${serverId}/vps-backup/schedules/${scheduleId}`, payload);
      await fetchAll();
      return true;
    }, t("vpsBackup.error.update"));

  const saveScheduleEdit = async () => {
    if (!editing || !editForm.name.trim()) return;
    const updated = await updateSchedule(editing.id, {
      name: editForm.name.trim(),
      cronExpression: editForm.cronExpression,
      backupType: editForm.backupType,
      paths: editForm.backupType === "custom" ? splitPaths(editForm.paths) : [],
      retentionDays: editForm.retentionDays ? Number(editForm.retentionDays) : null,
    });
    if (updated) setEditing(null);
  };

  const claimSchedule = async (schedule: BackupSchedule) => {
    await updateSchedule(schedule.id, { claimOwnership: true });
  };

  const toggleScheduleStatus = async (schedule: BackupSchedule) => {
    await updateSchedule(schedule.id, { status: schedule.status === "ACTIVE" ? "PAUSED" : "ACTIVE" });
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    await api.delete(deleteTarget.kind === "schedule"
      ? `/api/servers/${serverId}/vps-backup/schedules/${deleteTarget.id}`
      : `/api/servers/${serverId}/vps-backup/records/${deleteTarget.id}`);
    if (deleteTarget.kind === "record" && recordId) setRecordId(null);
    else if (deleteTarget.kind === "record" && records.length === 1 && page > 1) setPage(page - 1);
    await fetchAll();
    setDeleteTarget(null);
  };

  return {
    ...history, schedules, writeError, clearWriteError: () => setWriteError(null),
    triggering: triggerAction.busyKey, retrying: retryAction.busyKey, creating: createAction.busyKey !== null, savingScheduleId: saveAction.busyKey,
    showCreate, setShowCreate, manualPaths, setManualPaths, createForm, setCreateForm, cancelCreate, discardDialog,
    editingScheduleId: editing?.id ?? null, startEdit, editForm, setEditForm, cancelEdit,
    deleteTarget, setDeleteTarget, confirmDelete,
    handleTrigger, handleRetry, handleCreate, saveScheduleEdit, claimSchedule, toggleScheduleStatus,
  };
}
