import { cronExpressionProblem } from "@/lib/backup/schedule-cron";
import { formatBytes } from "@/lib/format/bytes";
import { describeCron, isFiveFieldCron } from "@/lib/scheduled-task/describe-cron";

type T = (k: string, vars?: Record<string, string | number>) => string;

/** The newest backup a schedule queued, as its record says now; `reason` is why it failed. */
export type ScheduleLastBackup = { id: string; status: string; fileSize: string | null; createdAt: string; reason?: string | null };

/** How the newest backup of a schedule ended (or that it has not yet), in one line. */
export function lastBackupState(t: T, backup: ScheduleLastBackup) {
  if (backup.status === "COMPLETED") return t("backupsPage.schedule.lastBackup.completed", { size: formatBytes(backup.fileSize) });
  if (backup.status === "FAILED") return t("backupsPage.schedule.lastBackup.failed", { reason: backup.reason ?? t("backupsPage.schedule.lastBackup.noReason") });
  if (backup.status === "PENDING" || backup.status === "RUNNING" || backup.status === "VOIDED" || backup.status === "PRUNING") {
    return t(`backupsPage.schedule.lastBackup.${backup.status.toLowerCase()}`);
  }
  return backup.status;
}

/**
 * The preview of a backup schedule's cron expression while it is typed, read with the scheduler's own rule: it never
 * describes one the save would refuse. The platform's and a server's backup schedules both use it.
 */
export function describeCronPreview(expr: string, t: T) {
  if (!isFiveFieldCron(expr)) return { text: t("backupsPage.schedule.cronError.5parts"), invalid: true };
  const problem = cronExpressionProblem(expr);
  if (problem) return { text: t(problem === "neverDue" ? "backupsPage.schedule.cronError.neverDue" : "backupsPage.schedule.cronError.invalid"), invalid: true };
  return { text: describeCron(expr, t) ?? t("backupsPage.schedule.cronPreview.custom"), invalid: false };
}
