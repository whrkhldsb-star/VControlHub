"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { backupRecordHref } from "@/lib/ui/deep-links";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { Dialog } from "@/components/ui/dialog";
import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";
import { ConfirmDialog } from "@/components/confirm-dialog";
import type { BackupType } from "@/lib/backup/service";
import { formatDateTime } from "@/lib/datetime/format";
import { APP_TIME_ZONE } from "@/lib/datetime/time-zone";
import { ActionButton } from "@/components/action-button";
import { Badge, CheckboxField } from "@/components/ui-primitives";
import { UI_INPUT, type Tone } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { describeCronPreview, lastBackupState } from "@/components/backup/schedule-preview";
import { clearIfUnchanged } from "@/lib/ui/form-draft";

/* ── Types ────────────────────────────────────────────────── */

type BackupSchedule = {
  id: string;
  name: string;
  cronExpression: string;
  backupType: BackupType;
  note: string | null;
  retentionDays: number | null;
  drillAfterBackup?: boolean;
  status: string;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastResult: string | null;
  /** The newest backup it queued, as its record says now. */
  lastBackup?: { id: string; status: string; fileSize: string | null; createdAt: string; completedAt: string | null; reason: string | null } | null;
  runCount: number;
  createdAt: string;
  creator?: { username: string | null; displayName: string | null; status?: string; mustChangePassword?: boolean } | null;
};

/** The dispatcher runs a schedule with its creator's permissions; no live creator means it is skipped every minute. */
function scheduleOwnerActive(schedule: BackupSchedule): boolean {
  if (schedule.creator === undefined) return true;
  return Boolean(schedule.creator) && schedule.creator!.status !== "DISABLED" && schedule.creator!.mustChangePassword !== true;
}

/* ── Helpers ──────────────────────────────────────────────── */

function getTypeLabel(t: (k: string, vars?: Record<string, string | number>) => string, type: BackupType): string {
  const map: Record<BackupType, string> = {
    DATABASE: t("backupsPage.schedule.type.database"),
    FILES: t("backupsPage.schedule.type.files"),
    FULL: t("backupsPage.schedule.type.full"),
  };
  return map[type];
}

function statusBadgeTone(status: string): Tone {
  if (status ==="ACTIVE") return "success";
  if (status ==="PAUSED") return "warning";
  return "danger";
}

function statusLabel(t: (k: string, vars?: Record<string, string | number>) => string, status: string): string {
  if (status ==="ACTIVE") return t("backupsPage.schedule.status.active");
  if (status ==="PAUSED") return t("backupsPage.schedule.status.paused");
  return t("backupsPage.schedule.status.disabled");
}

/* ── Form + List Component ────────────────────────────────── */

function ScheduleEditor({ schedule, refresh, onClose }: {
  schedule?: BackupSchedule;
  refresh: () => Promise<void>;
  onClose?: () => void;
}) {
  const { t } = useI18n();
  const prefix = schedule ? "edit-schedule-backup" : "schedule-backup";
  const [type, setType] = useState<BackupType>(schedule?.backupType ?? "DATABASE");
  const [name, setName] = useState(schedule?.name ?? "");
  const [cronExpression, setCronExpression] = useState(schedule?.cronExpression ?? "0 3 * * *");
  const [note, setNote] = useState(schedule?.note ?? "");
  const [retentionDays, setRetentionDays] = useState(schedule?.retentionDays?.toString() ?? "");
  const [drillAfterBackup, setDrillAfterBackup] = useState(schedule?.drillAfterBackup ?? false);
  const { run, busyKey, error, clearError } = useAsyncAction();
  const submitting = busyKey !== null;
  const [created, setCreated] = useState(false);
  const cronPreview = useMemo(() => describeCronPreview(cronExpression, t), [cronExpression, t]);
  const days = retentionDays === "" ? null : Number(retentionDays);
  const changes = schedule ? {
    ...(name.trim() !== schedule.name && { name: name.trim() }),
    ...(cronExpression.trim() !== schedule.cronExpression && { cronExpression: cronExpression.trim() }),
    ...(type !== schedule.backupType && { backupType: type }),
    ...(note.trim() !== (schedule.note ?? "") && { note: note.trim() }),
    ...(days !== schedule.retentionDays && { retentionDays: days }),
    ...(drillAfterBackup !== Boolean(schedule.drillAfterBackup) && { drillAfterBackup }),
  } : {};
  const dirty = Object.keys(changes).length > 0;
  const { requestDiscard, discardDialog } = useUnsavedChangesGuard({ dirty, onDiscard: onClose });

  const save = (event: React.FormEvent) => {
    event.preventDefault();
    setCreated(false);
    void run("save", async () => {
      if (schedule) {
        await api.patch("/api/backup-schedules", { id: schedule.id, ...changes });
        onClose?.();
      } else {
        await api.post("/api/backup-schedules", {
          name: name.trim() || t("backupsPage.schedule.nameTemplate", { type: getTypeLabel(t, type) }),
          cronExpression, backupType: type,
          ...(note.trim() && { note: note.trim() }),
          ...(days !== null && { retentionDays: days }),
          ...(drillAfterBackup && { drillAfterBackup }),
        });
        setCreated(true);
        clearIfUnchanged(setName, name, "");
        clearIfUnchanged(setNote, note, "");
        clearIfUnchanged(setRetentionDays, retentionDays, "");
        clearIfUnchanged(setDrillAfterBackup, drillAfterBackup, false);
      }
      await refresh();
    }, { fallback: t(schedule ? "backupsPage.schedule.updateFailed" : "backupsPage.schedule.failFallback") });
  };

  const fields = (
    <form onSubmit={save} className="space-y-4">
      <fieldset disabled={Boolean(schedule) && submitting} className="min-w-0 space-y-4">
        <div className="grid gap-3 md:grid-cols-[180px_1fr]">
          <div className="space-y-1.5">
            <label htmlFor={`${prefix}-name`} className="ui-label block">{t("backupsPage.schedule.nameLabel")}</label>
            <input id={`${prefix}-name`} value={name} onChange={(e) => setName(e.target.value)} placeholder={t("backupsPage.schedule.nameTemplate", { type: getTypeLabel(t, type) })} className={UI_INPUT} />
          </div>
          <div className="space-y-1.5">
            <label htmlFor={`${prefix}-type`} className="ui-label block">{t("common.backupType")}</label>
            <select id={`${prefix}-type`} value={type} onChange={(e) => setType(e.target.value as BackupType)} className={UI_INPUT}>
              <option value="DATABASE">{t("common.databaseBackup")}</option>
              <option value="FILES">{t("common.fileBackup")}</option>
              <option value="FULL">{t("common.fullBackup")}</option>
            </select>
          </div>
        </div>
        <div className="grid gap-3 md:grid-cols-[1fr_180px]">
          <div className="space-y-1.5">
            <label htmlFor={`${prefix}-cron`} className="ui-label block">{t("common.cronExpression")}</label>
            <input id={`${prefix}-cron`} value={cronExpression} onChange={(e) => { setCronExpression(e.target.value); clearError(); }} required placeholder="0 3 * * *"
              aria-invalid={cronPreview.invalid || undefined} aria-describedby={`${prefix}-cron-preview`} className={cn(UI_INPUT, "font-mono")} />
          </div>
          <div className="space-y-1.5">
            <label htmlFor={`${prefix}-retention`} className="ui-label block">{t("backupsPage.schedule.retentionLabel")}</label>
            <input id={`${prefix}-retention`} type="number" min={1} max={3650} value={retentionDays} onChange={(e) => setRetentionDays(e.target.value)} placeholder={t("backupsPage.schedule.retentionPlaceholder")} className={UI_INPUT} />
          </div>
        </div>
        <p id={`${prefix}-cron-preview`} data-inset className={cn("px-3 py-2 text-xs", cronPreview.invalid ? "text-[var(--danger)]" : "text-[var(--text-secondary)]")}>
          {t("common.preview")}{cronPreview.text}
          {cronPreview.invalid ? null : <span className="ml-1 text-[var(--text-muted)]">{t("backupsPage.schedule.timezone", { timezone: APP_TIME_ZONE })}</span>}
        </p>
        <div className="space-y-1.5">
          <label htmlFor={`${prefix}-note`} className="ui-label block">{t("backupsPage.schedule.noteLabel")}</label>
          <input id={`${prefix}-note`} value={note} onChange={(e) => setNote(e.target.value)} placeholder={t("backupsPage.schedule.notePlaceholder")} className={UI_INPUT} />
        </div>
        <CheckboxField label={t("backupsPage.schedule.drill")} checked={drillAfterBackup}
          hint={t("backupsPage.schedule.drillHint")} onChange={(event) => setDrillAfterBackup(event.target.checked)} />
        {retentionDays && (
          <p className="text-xs text-[var(--text-muted)]">{t("backupsPage.schedule.retentionHint")}</p>
        )}
      </fieldset>
      <div className="flex flex-wrap gap-2">
        <ActionButton variant="primary" type="submit" loading={submitting} disabled={submitting || cronPreview.invalid || Boolean(schedule && (!dirty || !name.trim()))}>
          {schedule ? t("common.saveChanges") : t(submitting ? "backupsPage.schedule.submitting" : "backupsPage.schedule.submit")}
        </ActionButton>
        {schedule && <ActionButton type="button" disabled={submitting} onClick={requestDiscard}>{t("common.cancel")}</ActionButton>}
      </div>
      {created && <p role="status" className="text-xs text-[var(--success)]">{t("backupsPage.schedule.success")}</p>}
      {error && <p role="alert" className="text-xs text-[var(--danger)]">{error}</p>}
      {discardDialog}
    </form>
  );
  if (!schedule) return <div data-inset className="p-4">{fields}</div>;
  return (
    <Dialog open size="lg" title={schedule.name} onClose={() => { if (!submitting) requestDiscard(); }}>
      {fields}
    </Dialog>
  );
}

export function ScheduleBackupForm() {
  const { t, locale } = useI18n();

  const [editing, setEditing] = useState<BackupSchedule | null>(null);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  // One row action at a time; a refused one is said where the list is.
  const { run: runRowAction, busyKey: rowActionId, error: rowError } = useAsyncAction();

  const list = useApiResource<BackupSchedule[]>({
    key: "backup-schedules",
    fetcher: async (signal) => (await api.get<{ schedules: BackupSchedule[] }>("/api/backup-schedules", { signal })).schedules ?? [],
    errorFallback: t("backupsPage.scheduleList.loadFailed"),
  });
  const schedules = list.data ?? [];
  const loadingList = list.loading && list.data === null;
  const listError = rowError ?? list.error;
  const fetchSchedules = list.reload;

  // The status the button names, not a flip: a press sent twice, or from a page that is behind, cannot undo itself.
  const setScheduleStatus = (id: string, status: "ACTIVE" | "PAUSED") => runRowAction(id, async () => {
    await api.patch("/api/backup-schedules", { id, status });
    await fetchSchedules();
  }, { fallback: t("backupsPage.schedule.updateFailed") });

  const claimSchedule = (id: string) => runRowAction(id, async () => {
    await api.patch("/api/backup-schedules", { id, claimOwnership: true });
    await fetchSchedules();
  }, { fallback: t("backupsPage.schedule.updateFailed") });

  // A refusal is shown in the dialog that asked: under the form it sat behind that dialog.
  const deleteSchedule = async (id: string) => {
    await api.delete(`/api/backup-schedules/${id}`);
    setPendingDeleteId(null);
    await fetchSchedules();
  };

  return (
    <div className="mt-4 space-y-4">
      <ScheduleEditor refresh={fetchSchedules} />
      {editing && <ScheduleEditor key={editing.id} schedule={editing} refresh={fetchSchedules} onClose={() => setEditing(null)} />}

      {/* Schedule list */}
      <div className="space-y-2">
        <h3 className="ui-title-group">{t("backupsPage.scheduleList.title")}</h3>
        {loadingList ? (
          <p className="text-xs text-[var(--text-muted)]">…</p>
        ) : listError ? (
          <div className="space-y-1 py-1" role="alert">
            <p className="text-xs text-[var(--danger)]">{listError}</p>
            <ActionButton
              size="xs"
              variant="ghost"
              onClick={() => void fetchSchedules()}
            >
              {t("backupsPage.scheduleList.retry")}
            </ActionButton>
          </div>
        ) : schedules.length === 0 ? (
          <div className="space-y-1 py-1">
            <p className="text-xs text-[var(--text-muted)]">{t("backupsPage.scheduleList.empty")}</p>
            <p className="text-xs text-[var(--text-muted)]">{t("backupsPage.scheduleList.emptyHint")}</p>
          </div>
        ) : (
          <div className="divide-y divide-[var(--border)] rounded-lg border border-[var(--border)]">
            {schedules.map((s) => (
              <div key={s.id} className="px-4 py-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-[var(--text-primary)]">{s.name}</span>
                      <Badge tone={statusBadgeTone(s.status)}>{statusLabel(t, s.status)}</Badge>
                      {!scheduleOwnerActive(s) && <Badge tone="warning">{t("backupsPage.schedule.ownerInvalid")}</Badge>}
                    </div>
                    <div className="mt-1 flex flex-wrap gap-3 text-xs text-[var(--text-muted)]">
                      <span className="font-mono">{s.cronExpression}</span>
                      <span>{getTypeLabel(t, s.backupType)}</span>
                      {s.drillAfterBackup && <span>{t("backupsPage.schedule.drill")}</span>}
                      <span>{t("backupsPage.schedule.runCount", { count: s.runCount })}</span>
                      {s.retentionDays && <span>{t("backupsPage.schedule.retentionLabel")}{t("common.colon")}{s.retentionDays}</span>}
                    </div>
                    <div className="mt-1 flex flex-wrap gap-3 text-xs text-[var(--text-muted)]">
                      {s.lastRunAt
                        ? <span>{t("backupsPage.schedule.lastRun", { time: formatDateTime(s.lastRunAt, locale) })}</span>
                        : <span>{t("backupsPage.schedule.lastRunNone")}</span>}
                      {s.status ==="ACTIVE" && s.nextRunAt
                        ? <span>{t("backupsPage.schedule.nextRun", { time: formatDateTime(s.nextRunAt, locale) })}</span>
                        : <span>{t("backupsPage.schedule.nextRunPaused")}</span>}
                    </div>
                    {s.lastBackup ? (
                      <p className={cn("mt-1 text-xs", s.lastBackup.status === "FAILED" ? "text-[var(--danger)]" : "text-[var(--text-muted)]")} data-testid="schedule-last-backup">
                        {t("backupsPage.schedule.lastBackup", { state: lastBackupState(t, s.lastBackup), time: formatDateTime(s.lastBackup.completedAt ?? s.lastBackup.createdAt, locale) })}{" "}
                        <Link href={backupRecordHref(s.lastBackup.id)} className="underline">{t("backupsPage.schedule.openBackup")}</Link>
                      </p>
                    ) : s.lastResult && (
                      <p className="mt-1 line-clamp-2 text-xs text-[var(--text-muted)]">{t("backupsPage.schedule.lastResult", { result: s.lastResult })}</p>
                    )}
                    {s.note && <p className="mt-1 text-xs text-[var(--text-muted)]">{s.note}</p>}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <ActionButton size="xs" variant="secondary" disabled={rowActionId !== null} onClick={() => setEditing(s)}>
                      {t("common.edit")}
                    </ActionButton>
                    {!scheduleOwnerActive(s) && (
                      <ActionButton
                        size="xs"
                        variant="secondary"
                        disabled={rowActionId !== null}
                        onClick={() => void claimSchedule(s.id)}
                      >
                        {t("backupsPage.schedule.claim")}
                      </ActionButton>
                    )}
                    <ActionButton
                      size="xs"
                      variant="secondary"
                      disabled={rowActionId !== null}
                      onClick={() => void setScheduleStatus(s.id, s.status === "ACTIVE" ? "PAUSED" : "ACTIVE")}
                    >
                      {t(s.status === "ACTIVE" ? "backupsPage.schedule.pause" : "backupsPage.schedule.resume")}
                    </ActionButton>
                    <ActionButton
                      size="xs"
                      variant="danger"
                      disabled={rowActionId !== null}
                      onClick={() => setPendingDeleteId(s.id)}
                    >
                      {t("backupsPage.schedule.delete")}
                    </ActionButton>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
      <ConfirmDialog open={pendingDeleteId !== null} title={t("backupsPage.schedule.deleteTitle")} description={t("backupsPage.schedule.deleteConfirm", { name: schedules.find((s) => s.id === pendingDeleteId)?.name ?? "" })} cancelLabel={t("common.cancel")} confirmLabel={t("common.confirmDelete")} onCancel={() => setPendingDeleteId(null)} onConfirm={() => pendingDeleteId && deleteSchedule(pendingDeleteId)} errorFallback={t("backupsPage.schedule.deleteFailed")} />
    </div>
  );
}
