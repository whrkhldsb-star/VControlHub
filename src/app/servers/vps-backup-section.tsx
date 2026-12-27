"use client";
import { Download, Loader2, Pencil, Play, Plus, RefreshCw, Trash2, X } from "@/components/icons";

import { useEffect, useId, useImperativeHandle, type Ref } from "react";
import { labelOr } from "@/lib/i18n/core";
import { useI18n } from "@/lib/i18n/use-locale";
import { formatBytes } from "@/lib/format/bytes";
import { formatDateTime } from "@/lib/datetime/format";

import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { CountBadge } from "@/components/page-shell";
import { StatusBadge } from "@/components/status-badge";
import { FormField, IconButton, InlineLoading, Notice } from "@/components/ui-primitives";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { lastBackupState } from "@/components/backup/schedule-preview";
import { getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import { useVpsBackup } from "./use-vps-backup";
import { PRESET_OPTIONS, ScheduleFormFields, formatDuration, scheduleOwnerActive } from "./vps-backup-schedule-form";

function VpsBackupSchedules({ backup, canManage, presetLabel }: {
  backup: ReturnType<typeof useVpsBackup>;
  canManage: boolean;
  presetLabel: (type: string) => string;
}) {
  const { t, locale } = useI18n();
  const {
    schedules, records, setRecordId, creating, savingScheduleId, showCreate, setShowCreate,
    createForm, setCreateForm, cancelCreate, editingScheduleId, startEdit, editForm, setEditForm,
    cancelEdit, setDeleteTarget, handleCreate, saveScheduleEdit, claimSchedule,
    toggleScheduleStatus,
  } = backup;
  const scheduleStatusLabel = (status: string) =>
    status === "ACTIVE" ? t("vpsBackup.status.active") : t("vpsBackup.status.paused");

  return (
    <div data-tile className="p-3">
      <div className="mb-2 flex items-center justify-between">
        <div className="flex items-center gap-2 text-sm font-medium text-[var(--text-secondary)]">
          <span>{t("vpsBackup.schedules")}</span>
          <CountBadge>{schedules.length}</CountBadge>
        </div>
        {canManage ? (
          <ActionButton size="sm" variant="outline"
            disabled={creating}
            onClick={() => showCreate ? cancelCreate() : setShowCreate(true)}
            aria-label={showCreate ? t("common.close") : t("vpsBackup.addSchedule")}>
            {showCreate ? <X size={16} aria-hidden /> : <Plus size={16} aria-hidden />}
            {showCreate ? t("common.cancel") : t("vpsBackup.addSchedule")}
          </ActionButton>
        ) : null}
      </div>

      {showCreate ? (
        <div data-tile className="mb-3 space-y-2 p-3">
          <ScheduleFormFields
            form={createForm}
            onChange={setCreateForm}
            presetLabel={presetLabel}
            submitLabel={t("vpsBackup.create")}
            submitting={creating}
            onSubmit={handleCreate}
          />
        </div>
      ) : null}

      {schedules.length === 0 ? (
        <div className="space-y-2 py-2">
          <div className="text-xs text-[var(--text-muted)]">
            {t("vpsBackup.noSchedules")}
          </div>
          <p className="text-xs text-[var(--text-secondary)]">
            {t("vpsBackup.emptyHint")}
          </p>
          {canManage && !showCreate ? (
            <div className="flex flex-wrap gap-2">
              <ActionButton size="sm" variant="primary"
                onClick={() => {
                  setCreateForm({
                    name: t("vpsBackup.quick.nginxName"),
                    cronExpression: "0 3 * * *",
                    backupType: "nginx-config",
                    paths: "",
                    retentionDays: "7",
                  });
                  setShowCreate(true);
                }}>
                {t("vpsBackup.quick.nginx")}
              </ActionButton>
              <ActionButton size="sm" variant="secondary"
                onClick={() => {
                  setCreateForm({
                    name: t("vpsBackup.quick.websiteName"),
                    cronExpression: "0 4 * * *",
                    backupType: "website-files",
                    paths: "",
                    retentionDays: "7",
                  });
                  setShowCreate(true);
                }}>
                {t("vpsBackup.quick.website")}
              </ActionButton>
              <ActionButton size="sm" variant="outline"
                onClick={() => setShowCreate(true)}>
                {t("vpsBackup.addSchedule")}
              </ActionButton>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="space-y-1.5">
          {schedules.map((s) => {
            const isEditing = editingScheduleId === s.id;
            const isSaving = savingScheduleId === s.id;
            return (
              <div key={s.id} data-tile className="px-3 py-2">
                {isEditing ? (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium text-[var(--text-primary)]">{t("vpsBackup.editSchedule", { name: s.name })}</span>
                      <ActionButton size="xs" variant="ghost" type="button" disabled={isSaving} onClick={cancelEdit}>
                        {t("common.cancel")}
                      </ActionButton>
                    </div>
                    <ScheduleFormFields
                      form={editForm}
                      onChange={setEditForm}
                      presetLabel={presetLabel}
                      submitLabel={t("vpsBackup.save")}
                      submitting={isSaving}
                      onSubmit={() => void saveScheduleEdit()}
                    />
                  </div>
                ) : (
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm text-[var(--text-primary)]">{s.name}</div>
                      <div className="text-xs text-[var(--text-muted)]">
                        {presetLabel(s.backupType)} · {s.cronExpression} · {scheduleStatusLabel(s.status)} · {t("vpsBackup.retention")}{t("common.colon")}{s.retentionDays ? `${s.retentionDays}d` : t("vpsBackup.retentionNone")}
                      </div>
                      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-[var(--text-muted)]">
                        <span>{t("vpsBackup.lastRun", { time: formatDateTime(s.lastRunAt, locale) })}</span>
                        <span>{t("vpsBackup.nextRun", { time: s.status === "ACTIVE" ? formatDateTime(s.nextRunAt, locale) : t("vpsBackup.noNextRun") })}</span>
                      </div>
                      {s.lastBackup ? (
                        <p className={cn("mt-1 text-xs", s.lastBackup.status === "FAILED" ? "text-[var(--danger)]" : "text-[var(--text-muted)]")}>
                          {t("backupsPage.schedule.lastBackup", { state: lastBackupState(t, s.lastBackup), time: formatDateTime(s.lastBackup.createdAt, locale) })}{" "}
                          {records.some(record => record.id === s.lastBackup?.id) ? (
                            <a href={`#vps-backup-record-${s.lastBackup.id}`} onClick={event => {
                              // Keep the inventory's hash and the unsaved-changes history entry intact.
                              event.preventDefault();
                              document.getElementById(event.currentTarget.hash.slice(1))?.scrollIntoView?.({ block: "nearest" });
                            }} className="underline">{t("backupsPage.schedule.openBackup")}</a>
                          ) : (
                            <button type="button" onClick={() => setRecordId(s.lastBackup!.id)} className="underline">{t("backupsPage.schedule.openBackup")}</button>
                          )}
                        </p>
                      ) : s.lastResult ? (
                        <p className="mt-1 line-clamp-2 text-xs text-[var(--text-muted)]">{t("backupsPage.schedule.lastResult", { result: s.lastResult })}</p>
                      ) : null}
                      {!scheduleOwnerActive(s) && (
                        <p className="mt-1 text-xs text-[var(--warning)]">
                          {t("vpsBackup.ownerInvalid")}
                          {canManage && (
                            <button type="button" className="ml-2 underline underline-offset-2" disabled={isSaving} onClick={() => void claimSchedule(s)}>
                              {t("vpsBackup.claimOwner")}
                            </button>
                          )}
                        </p>
                      )}
                    </div>
                    {canManage ? (
                      <div className="flex shrink-0 items-center gap-1">
                        <IconButton
                          disabled={editingScheduleId !== null || isSaving}
                          label={t("vpsBackup.editSchedule", { name: s.name })}
                          onClick={() => startEdit(s)}
                          className="h-8 w-8 text-xs"
                        ><Pencil size={14} aria-hidden /></IconButton>
                        <ActionButton size="sm"
                          type="button"
                          variant={s.status === "ACTIVE" ? "outline" : "success"}
                          onClick={() => void toggleScheduleStatus(s)}
                          disabled={isSaving}>
                          {s.status === "ACTIVE" ? t("vpsBackup.pause") : t("vpsBackup.resume")}
                        </ActionButton>
                        <IconButton label={t("vpsBackup.deleteSchedule", { name: s.name })} tone="danger" onClick={() => { setDeleteTarget({ kind: "schedule", id: s.id, name: s.name }); }} className="h-8 w-8 text-xs"><Trash2 size={16} aria-hidden /></IconButton>
                      </div>
                    ) : null}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function VpsBackupSection({
  serverId,
  serverName,
  canManage,
  openRecordRef,
}: {
  serverId: string;
  serverName: string;
  canManage: boolean;
  openRecordRef?: Ref<(id: string) => void>;
}) {
  const { t, locale } = useI18n();
  const manualId = useId();
  const backup = useVpsBackup(serverId);
  const {
    records, canDownload, loading, readError, fetchAll, writeError, clearWriteError, page, setPage,
    hasMore, recordId, setRecordId, recordsLoading, triggering, retrying, manualPaths,
    setManualPaths, discardDialog, deleteTarget, setDeleteTarget, confirmDelete, handleTrigger,
    handleRetry,
  } = backup;

  const loadedRecordId = recordId && records[0]?.id === recordId ? recordId : null;
  useImperativeHandle(openRecordRef, () => (id: string) => {
    if (id === loadedRecordId) document.getElementById(`vps-backup-record-${id}`)?.scrollIntoView?.({ block: "nearest" });
    else setRecordId(id);
  }, [loadedRecordId, setRecordId]);
  useEffect(() => {
    if (loadedRecordId) document.getElementById(`vps-backup-record-${loadedRecordId}`)?.scrollIntoView?.({ block: "nearest" });
  }, [loadedRecordId]);

  const presetLabel = (type: string) => labelOr(t, `vpsBackup.preset.${type}`, type);

  const record = deleteTarget?.kind === "record" ? deleteTarget : null;
  const copies = [
    record?.localPath && t("backupsPage.vps.localArchive"),
    record?.offsiteKey && t("backupsPage.vps.offsiteCopy"),
  ].filter(Boolean).join(t("common.listSeparator"));

  if (loading) {
    return (
      <div data-tile className="p-3">
        <InlineLoading label={t("vpsBackup.loading")} />
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {readError ? <Notice tone="danger" compact action={{ label: t("common.retry"), onClick: () => void fetchAll() }}>{readError}</Notice> : null}
      {writeError ? <Notice tone="danger" compact onDismiss={clearWriteError} dismissLabel={t("common.close")}>{writeError}</Notice> : null}

      {/* A read-only user may inspect records and schedules, but must not be
          offered a trigger that the server will reject. */}
      {canManage ? <div data-tile className="p-3">
        <div className="mb-2 text-sm font-medium text-[var(--text-secondary)]">
          {t("vpsBackup.manualTrigger")}
        </div>
        <div className="mb-2">
          <FormField label={t("vpsBackup.pathsPlaceholder")} htmlFor={manualId}>
          <textarea id={manualId}
            className={`${UI_INPUT} min-h-[64px] w-full text-xs`}
            placeholder={t("vpsBackup.pathsPlaceholder")}
            aria-label={t("vpsBackup.pathsPlaceholder")}
            value={manualPaths}
            onChange={(e) => setManualPaths(e.target.value)}
          />
          </FormField>
          <p className="mt-1 text-xs text-[var(--text-muted)]">{t("vpsBackup.manualCustomPathsHint")}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {PRESET_OPTIONS.map((preset) => (
            <ActionButton size="sm" variant="secondary"
              key={preset}
              disabled={triggering !== null || (preset === "custom" && !manualPaths.trim())}
              onClick={() => handleTrigger(preset)}>
              {triggering === preset ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <Play size={12} aria-hidden />}
              {presetLabel(preset)}
            </ActionButton>
          ))}
        </div>
      </div> : null}

      <VpsBackupSchedules backup={backup} canManage={canManage} presetLabel={presetLabel} />

      {/* Records */}
      <div data-tile className="p-3">
        <div className="mb-2 flex items-center gap-2 text-sm font-medium text-[var(--text-secondary)]">
          <span>{t("vpsBackup.records")}</span>
          <CountBadge>{records.length}</CountBadge>
          {recordId && (
            <ActionButton size="sm" variant="ghost" onClick={() => setRecordId(null)}>{t("vpsBackup.backToRecords")}</ActionButton>
          )}
        </div>
        {recordsLoading ? (
          <InlineLoading label={t("vpsBackup.loading")} />
        ) : records.length === 0 ? (
          <div className="py-2 text-xs text-[var(--text-muted)]">
            {!readError && t(recordId ? "vpsBackup.recordMissing" : "vpsBackup.noRecords")}
          </div>
        ) : (
          <div className="max-h-64 space-y-1.5 overflow-y-auto">
            {records.map((r) => (
              <div
                key={r.id}
                id={`vps-backup-record-${r.id}`}
                data-tile className="flex scroll-mt-20 items-start justify-between px-3 py-2"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-sm text-[var(--text-primary)]">
                      {presetLabel(r.backupType)}
                    </span>
                    <StatusBadge tone={r.status === "COMPLETED" ? "success" : r.status === "FAILED" ? "danger" : "warning"}>{getDomainStatusLabel(t, r.status)}</StatusBadge>
                  </div>
                  <div className="mt-0.5 text-xs text-[var(--text-muted)]">
                    {formatDateTime(r.createdAt, locale)}
                    {" · "}
                    {formatBytes(r.fileSize)}
                    {" · "}
                    {formatDuration(r.durationMs)}
                    {r.offsiteKey ? ` · ${t("vpsBackup.offsiteShort")}` : ""}
                  </div>
                  {r.errorMessage ? (
                    // The whole reason: it was one cut line. It wraps, and scrolls in place when it is long.
                    <div className="mt-1 max-h-24 overflow-y-auto whitespace-pre-wrap break-words text-xs text-[var(--danger)]/80">
                      {r.errorMessage}
                    </div>
                  ) : null}
                </div>
                <div className="ml-2 flex shrink-0 items-center gap-1.5">
                  {canDownload && r.status === "COMPLETED" && (r.localPath || r.offsiteKey) ? (
                    <a
                      href={`/api/servers/${serverId}/vps-backup/records/${r.id}/download`}
                      aria-label={t("vpsBackup.downloadRecord")}
                      title={t("vpsBackup.downloadRecord")}
                      className="inline-flex h-8 w-8 items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                    >
                      <Download size={16} aria-hidden />
                    </a>
                  ) : null}
                  {canManage && r.status === "FAILED" ? (
                    <IconButton
                      label={t("vpsBackup.retryRecord")}
                      onClick={() => handleRetry(r.id)}
                      disabled={retrying === r.id}
                      className="h-8 w-8 text-xs"
                    >
                      <RefreshCw size={16} aria-hidden />
                    </IconButton>
                  ) : null}
                  {canManage ? (
                    <IconButton label={t("vpsBackup.deleteRecord")} tone="danger" onClick={() => setDeleteTarget({ ...r, kind: "record" })} className="h-8 w-8 text-xs"><Trash2 size={16} aria-hidden /></IconButton>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        )}
        {!recordId && (page > 1 || hasMore) && (
          <nav aria-label={t("common.pagination.label")} className="flex items-center justify-end gap-2">
            <ActionButton size="sm" variant="secondary" disabled={page === 1} onClick={() => setPage(page - 1)}>{t("common.pagination.previous")}</ActionButton>
            <span>{page}</span>
            <ActionButton size="sm" variant="secondary" disabled={!hasMore} onClick={() => setPage(page + 1)}>{t("common.pagination.next")}</ActionButton>
          </nav>
        )}
      </div>
      {discardDialog}
      <ConfirmDialog
        open={deleteTarget !== null}
        title={deleteTarget?.kind === "schedule" ? t("vpsBackup.deleteScheduleTitle") : t("vpsBackup.deleteRecord")}
        description={deleteTarget?.kind === "schedule" ? t("vpsBackup.deleteScheduleConfirm", { name: deleteTarget.name }) : record && (
          <div className="space-y-1 [overflow-wrap:anywhere]">
            <p className="font-medium text-[var(--text-primary)]">{serverName} · {presetLabel(record.backupType)}</p>
            <p>
              {formatDateTime(record.createdAt, locale)} · {getDomainStatusLabel(t, record.status)}
              {record.fileSize != null && ` · ${formatBytes(record.fileSize)}`}
            </p>
            <p>{copies ? t("vpsBackup.deleteRecordConfirm", { copies }) : t("backupsPage.vps.recordOnly")}</p>
          </div>
        )}
        cancelLabel={t("common.cancel")}
        confirmLabel={t("vpsBackup.confirmDelete")}
        errorFallback={t("vpsBackup.error.delete")}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={confirmDelete}
        closeOnBackdrop={false}
      />
    </div>
  );
}
