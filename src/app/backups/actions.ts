"use server";

import { revalidatePath } from "next/cache";

import { sessionHasPermission } from "@/lib/auth/authorization";
import { requireSession } from "@/lib/auth/require-session";
import { auditUserAction } from "@/lib/audit/service";
import { prisma } from "@/lib/db";
import { publishOperationTasksUpdated } from "@/lib/ws/operation-task-events";
import { enqueueJob } from "@/lib/job/service";
import { BACKUP_CREATE_JOB_TYPE } from "@/lib/backup/job-worker";
import { createBackupSchema } from "@/lib/backup/schema";
import { createBackupRecord } from "@/lib/backup/service";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { getErrorMessage } from "@/lib/http/error-message";
import { withServerActionLocale } from "@/lib/i18n/server-locale";
import { firstSchemaSentence } from "@/lib/i18n/schema-copy";

export type BackupActionState = {
  success: boolean;
  error?: string;
  /** The queued task, as the task centre addresses it (`job:<id>`). */
  taskId?: string;
};

export async function createBackupAction(_prev: BackupActionState, formData: FormData): Promise<BackupActionState> {
  return withServerActionLocale(() => createBackupActionImpl(_prev, formData));
}

async function createBackupActionImpl(_prev: BackupActionState, formData: FormData): Promise<BackupActionState> {
  const session = await requireSession("/backups");
  const locale = await getServerLocale();
  const tr = (key: string, vars?: Record<string, string | number>) => t(key, locale, vars);
  if (!sessionHasPermission(session, "backup:create")) {
    return { success: false, error: tr("backupsPage.action.noPermission") };
  }

  const parsed = createBackupSchema.safeParse({
    type: String(formData.get("type") || "").trim(),
    note: String(formData.get("note") || ""),
  });
  if (!parsed.success) {
    return { success: false, error: firstSchemaSentence(parsed.error) ?? tr("backupsPage.action.invalidInput") };
  }

  let queued;
  try {
    queued = await prisma.$transaction(async (tx) => {
      const backup = await createBackupRecord({
        type: parsed.data.type, createdBy: session.userId, teamId: null, note: parsed.data.note,
      }, tx);
      const job = await enqueueJob({
        type: BACKUP_CREATE_JOB_TYPE,
        title: tr("backupsPage.action.jobTitle", { type: tr(`backupsPage.action.typeLabel.${parsed.data.type}`) }),
        payload: { backupId: backup.id, teamId: null },
        createdBy: session.userId, teamId: null, maxAttempts: 1,
      }, tx);
      return { backupId: backup.id, jobId: job.id };
    });
  } catch (enqueueErr) {
    return {
      success: false,
      error: getErrorMessage(enqueueErr, tr("backupsPage.action.enqueueFailed")),
    };
  }
  publishOperationTasksUpdated({ source: "backup", ownerUserId: session.userId, teamId: null });
  publishOperationTasksUpdated({ source: "job", ownerUserId: session.userId, teamId: null });
  await auditUserAction(session.userId, "backup.create", {
    ...queued,
    async: true,
    via: "server-action",
  }, undefined, null);
  revalidatePath("/backups");
  return { success: true, taskId: `job:${queued.jobId}` };
}
