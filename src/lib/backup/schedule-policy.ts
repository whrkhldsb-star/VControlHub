import { ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { cronExpressionProblem } from "./schedule-cron";

/** How often the scheduler dispatches due occurrences: a due one older than this was missed, not just not reached yet. */
export const BACKUP_SCHEDULE_TICK_MS = 60_000;

export function validateScheduleName(value: string) {
  const name = value.trim();
  if (!name) throw new ValidationError(t("backend.backup.scheduleNameRequired"));
  if (name.length > 100) throw new ValidationError(t("backend.backup.scheduleNameTooLong"));
  return name;
}

export function validateCronExpression(expr: string): string {
  const trimmed = expr.trim();
  if (!trimmed) throw new ValidationError(t("backend.backup.cronRequired"));
  const problem = cronExpressionProblem(trimmed);
  if (problem) throw new ValidationError(t(problem === "neverDue" ? "backend.backup.cronNeverDue" : "backend.backup.cronInvalid"));
  return trimmed;
}

export type BackupOccurrence = {
  id: string;
  name: string;
  backupType: string;
  cronExpression: string;
  createdById: string | null;
  nextRunAt: Date | null;
  updatedAt: Date;
};

/** Match the observed revision and occurrence before advancing the cron.
 * Callers add the platform owner and note, or the server and custom paths. */
export function backupOccurrenceWhere(schedule: BackupOccurrence) {
  const { id, name, backupType, cronExpression, createdById, nextRunAt, updatedAt } = schedule;
  return { id, name, backupType, cronExpression, createdById, nextRunAt, updatedAt, status: "ACTIVE" };
}
