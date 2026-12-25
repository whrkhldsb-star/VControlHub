import { apiCopy } from "@/lib/i18n/api-copy";

import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { backupFailureSentence } from "@/lib/backup/failure-sentence";
import {
  createBackupSchedule,
  latestScheduledBackups,
  listBackupSchedules,
  toggleBackupSchedule,
  updateBackupSchedule,
} from "@/lib/backup/schedule-service";
import { backupSchedulePatchIntent, createBackupScheduleSchema, patchBackupScheduleSchema } from "@/lib/backup/schedule-schema";
import { auditUserAction } from "@/lib/auth/audit-log";
import { localizeStoredText } from "@/lib/i18n/stored-sentences";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withApiRoute(request, { permission: "backup:read" }, async ({ session }) => {
    // The last result is a sentence the scheduler stored; it is said in the reader's language.
    const schedules = await listBackupSchedules("all", session);
    const latest = await latestScheduledBackups(schedules.map((schedule) => schedule.id), session);
    return jsonResponse({ schedules: schedules.map((schedule) => {
      const backup = latest.get(schedule.id);
      return {
        ...schedule, lastResult: localizeStoredText(schedule.lastResult),
        // How the newest backup it queued ended, not only that it was queued; the failure in one sentence.
        lastBackup: backup ? {
          id: backup.id, status: backup.status, fileSize: backup.fileSize, createdAt: backup.createdAt.toISOString(),
          completedAt: backup.completedAt?.toISOString() ?? null,
          reason: backup.status === "FAILED" ? backupFailureSentence(localizeStoredText(backup.errorMessage)) : null,
        } : null,
      };
    }) });
  });
}

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "backup:create",
      rateLimit: GENERAL_WRITE_LIMIT,
      errorStatus: 400,
      errorMessage: apiCopy("apiCopy.failed.to.create.backup.schedule.e2ba58e9"),
      bodySchema: createBackupScheduleSchema,
    },
    async ({ session, body }) => {
      // The bodySchema enforces shape; createBackupSchedule re-validates
      // cron + backupType + retention at the service layer for defense in
      // depth (service is also callable from the worker/tests).
      const schedule = await createBackupSchedule({
        ...body,
        createdById: session.userId,
        teamId: null,
      });
      await auditUserAction(session.userId ?? "", "backup-schedule.create", { scheduleId: schedule.id }, undefined, null);
      return jsonResponse({ schedule }, { status: 201 });
    },
  );
}

export async function PATCH(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "backup:create",
      rateLimit: GENERAL_WRITE_LIMIT,
      errorStatus: 400,
      errorMessage: apiCopy("apiCopy.failed.to.update.backup.schedule.4fa77962"),
      bodySchema: patchBackupScheduleSchema,
    },
    async ({ session, body }) => {
      const intent = backupSchedulePatchIntent(body);
      if (intent.kind === "toggle") {
        const result = await toggleBackupSchedule(intent.id, session);
        await auditUserAction(
          session.userId ?? "",
          "backup-schedule.update",
          {
            scheduleId: intent.id,
            mode: "toggle",
            status: result.status,
          },
          undefined,
          result.teamId ?? null,
        );
        return jsonResponse({ schedule: { ...result, lastResult: localizeStoredText(result.lastResult) } });
      }
      const { id, changes } = intent;
      const result = await updateBackupSchedule(id, changes, session);
      await auditUserAction(
        session.userId ?? "",
        "backup-schedule.update",
        {
          scheduleId: id,
          mode: "patch",
          fields: Object.keys(changes),
          // Pausing and resuming set the status now: the audit still says which way it went.
          ...(changes.status !== undefined && { status: result.status }),
        },
        undefined,
        result.teamId ?? null,
      );
      return jsonResponse({ schedule: { ...result, lastResult: localizeStoredText(result.lastResult) } });
    },
  );
}
