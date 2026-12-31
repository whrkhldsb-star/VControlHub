/**
 * Zod schemas for the backup-schedule API.
 *
 * Mirrors the validation in `schedule-service.ts` but as declarative zod
 * schemas so `withApiRoute({ bodySchema })` can surface field-level errors
 * without the route handler repeating validation logic.
 */
import { z } from "zod";

import { ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";

export const backupTypeSchema = z.enum(["DATABASE", "FILES", "FULL"]);

export const createBackupScheduleSchema = z.object({
  name: z.string().trim().min(1, "Schedule name is required").max(100, "Schedule name is too long"),
  cronExpression: z.string().trim().min(1, "Cron expression is required").max(100),
  backupType: backupTypeSchema,
  drillAfterBackup: z.boolean().optional(),
  note: z.string().trim().max(500, "Note is too long").optional(),
  retentionDays: z.number().int().min(1).max(3650, "Retention days must be between 1 and 3650").nullable().optional(),
});

export const updateBackupScheduleSchema = createBackupScheduleSchema
  .partial()
  .extend({
    id: z.string().trim().min(1),
    status: z.enum(["ACTIVE", "PAUSED", "DISABLED"]).optional(),
    /** Make the caller the creator whose permissions the dispatcher uses. */
    claimOwnership: z.literal(true).optional(),
  });

export const toggleBackupScheduleSchema = z.object({
  toggleId: z.string().trim().min(1),
});

// Every way a change is named, in one object: an edit (the target status is one) or the toggle older pages send.
export const patchBackupScheduleSchema = updateBackupScheduleSchema
  .partial({ id: true })
  .extend(toggleBackupScheduleSchema.partial().shape);

/**
 * A change is one intent on one schedule. A body that names the schedule twice with the same id still means that
 * schedule; a toggle with an edit or with another schedule is refused, where the toggle used to win silently.
 */
export function backupSchedulePatchIntent(body: z.infer<typeof patchBackupScheduleSchema>) {
  const { id, toggleId, ...changes } = body;
  const edits = Object.values(changes).some((value) => value !== undefined);
  if (toggleId && ((id && id !== toggleId) || edits)) throw new ValidationError(t("backend.request.oneChangeAtATime"));
  if (toggleId) return { kind: "toggle", id: toggleId } as const;
  if (!id) throw new ValidationError(apiCopy("apiCopy.missing.schedule.id.19c58202"));
  return { kind: "update", id, changes } as const;
}
