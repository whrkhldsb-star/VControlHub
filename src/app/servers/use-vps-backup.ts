"use client";

import { useState } from "react";

import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { useVisibilityInterval } from "@/lib/hooks/use-visibility-interval";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import {
  emptyScheduleForm,
  splitPaths,
  type BackupRecord,
  type BackupSchedule,
  type DeleteTarget,
  type ScheduleForm,
} from "./vps-backup-schedule-form";

type BackupState = { schedules: BackupSchedule[]; records: BackupRecord[]; canDownload: boolean; hasMore: boolean };

const NO_SCHEDULES: BackupSchedule[] = [];
const NO_RECORDS: BackupRecord[] = [];

/** A server's VPS backup schedules and records, and what can be done with them from its page. */
export function useVpsBackup(serverId: string) {
  const { t } = useI18n();
  // One notice for the section: the latest failure, of a read or of an action, until the next action starts.
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const state = useApiResource<BackupState>({
    key: JSON.stringify([serverId, page]),
    fetcher: async (signal) => {
      const [schedData, recData] = await Promise.all([
        api.get<{ schedules?: BackupSchedule[] }>(`/api/servers/${serverId}/vps-backup/schedules`, { signal }),
        api.get<Omit<BackupState, "schedules">>(`/api/servers/${serverId}/vps-backup/records${page > 1 ? "?page=" + page : ""}`, { signal }),
      ]);
      return { schedules: schedData.schedules ?? [], records: recData.records ?? [], canDownload: recData.canDownload === true, hasMore: recData.hasMore === true };
    },
    onError: (cause) => setError(getErrorMessage(cause, t("vpsBackup.error.unknown"))),
  });
  const { reload: fetchAll } = state;
  const schedules = state.data?.schedules ?? NO_SCHEDULES;
  const records = state.data?.records ?? NO_RECORDS;
  const canDownload = state.data?.canDownload ?? false;
  const loading = state.loading && state.data === null;

  // Backups run asynchronously in the worker (up to ~10 min). Without polling
  // the user stares at a PENDING/RUNNING row and never sees it flip to
  // COMPLETED/FAILED (nor the error message) unless they manually refresh.
  // Poll every 5s while any record is in flight, and stop once all settle. A slower read is waited for, not started over.
  const hasInFlight = records.some(
    (r) => r.status === "PENDING" || r.status === "RUNNING",
  );
  useVisibilityInterval(() => { if (!state.loading) void fetchAll(); }, hasInFlight ? 5000 : null);

  const [showCreate, setShowCreate] = useState(false);
  const [manualPaths, setManualPaths] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget>(null);
  const [editingScheduleId, setEditingScheduleId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<ScheduleForm>(emptyScheduleForm);
  const [createForm, setCreateForm] = useState<ScheduleForm>(emptyScheduleForm);
  const { requestDiscard, discardDialog } = useUnsavedChangesGuard({
    dirty: showCreate && JSON.stringify(createForm) !== JSON.stringify(emptyScheduleForm()),
    onDiscard: () => { setShowCreate(false); setCreateForm(emptyScheduleForm()); },
  });

  // Each kind of action has its own busy state; their failures share the section's notice.
  const triggerAction = useAsyncAction();
  const retryAction = useAsyncAction();
  const createAction = useAsyncAction();
  const saveAction = useAsyncAction();
  const start = <R,>(action: ReturnType<typeof useAsyncAction>, key: string, work: () => Promise<R>, fallback: string) => {
    setError(null);
    return action.run(key, work, { fallback, onError: setError });
  };

  // Plain requests from here on: a refusal is thrown with its sentence. Read by hand in raw mode, these
  // four showed the `error` field of the answer, which for a missing permission is the word "Forbidden".
  const handleTrigger = (backupType: string) => start(triggerAction, backupType, async () => {
    await api.post(`/api/servers/${serverId}/vps-backup/records`, {
      backupType,
      ...(backupType === "custom"
        ? { paths: splitPaths(manualPaths) }
        : {}),
    });
    if (page > 1) setPage(1);
    else await fetchAll();
  }, t("vpsBackup.error.trigger"));

  const handleRetry = (recordId: string) => start(retryAction, recordId, async () => {
    await api.post(`/api/servers/${serverId}/vps-backup/records/${recordId}/retry`);
    if (page > 1) setPage(1);
    else await fetchAll();
  }, t("vpsBackup.error.trigger"));

  const handleCreate = () => start(createAction, "create", async () => {
    await api.post(`/api/servers/${serverId}/vps-backup/schedules`, {
      name: createForm.name,
      cronExpression: createForm.cronExpression,
      backupType: createForm.backupType,
      paths: createForm.backupType === "custom" ? splitPaths(createForm.paths) : undefined,
      retentionDays: createForm.retentionDays
        ? Number(createForm.retentionDays)
        : undefined,
    });
    setShowCreate(false);
    setCreateForm(emptyScheduleForm());
    await fetchAll();
  }, t("vpsBackup.error.create"));

  const updateSchedule = async (scheduleId: string, payload: Record<string, unknown>, fallback: string): Promise<boolean> => {
    const updated = await start(saveAction, scheduleId, async () => {
      await api.patch(`/api/servers/${serverId}/vps-backup/schedules/${scheduleId}`, payload);
      await fetchAll();
      return true;
    }, fallback);
    return updated ?? false;
  };

  const saveScheduleEdit = async () => {
    if (!editingScheduleId || !editForm.name.trim()) return;
    const updated = await updateSchedule(editingScheduleId, {
      name: editForm.name.trim(),
      cronExpression: editForm.cronExpression,
      backupType: editForm.backupType,
      // Clear stale custom paths when a preset is selected.
      paths: editForm.backupType === "custom" ? splitPaths(editForm.paths) : [],
      retentionDays: editForm.retentionDays ? Number(editForm.retentionDays) : null,
    }, t("vpsBackup.error.update"));
    if (updated) setEditingScheduleId(null);
  };

  const claimSchedule = async (schedule: BackupSchedule) => {
    await updateSchedule(schedule.id, { claimOwnership: true }, t("vpsBackup.error.update"));
  };

  const toggleScheduleStatus = async (schedule: BackupSchedule) => {
    await updateSchedule(
      schedule.id,
      { status: schedule.status === "ACTIVE" ? "PAUSED" : "ACTIVE" },
      t("vpsBackup.error.update"),
    );
  };

  // A refused deletion is shown in the dialog that asked for it, which stays open: the section's notice is
  // behind it.
  const confirmDelete = async () => {
    if (!deleteTarget) return;
    await api.delete(deleteTarget.kind === "schedule"
      ? `/api/servers/${serverId}/vps-backup/schedules/${deleteTarget.id}`
      : `/api/servers/${serverId}/vps-backup/records/${deleteTarget.id}`);
    if (deleteTarget.kind === "record" && records.length === 1 && page > 1) setPage(page - 1);
    else await fetchAll();
    setDeleteTarget(null);
  };

  return {
    schedules, records, canDownload, loading, error, setError, fetchAll,
    page, setPage, hasMore: state.data?.hasMore ?? false,
    triggering: triggerAction.busyKey,
    retrying: retryAction.busyKey,
    creating: createAction.busyKey !== null,
    savingScheduleId: saveAction.busyKey,
    showCreate, setShowCreate, manualPaths, setManualPaths, createForm, setCreateForm, requestDiscard, discardDialog,
    editingScheduleId, setEditingScheduleId, editForm, setEditForm,
    deleteTarget, setDeleteTarget, confirmDelete,
    handleTrigger, handleRetry, handleCreate, saveScheduleEdit, claimSchedule, toggleScheduleStatus,
  };
}
