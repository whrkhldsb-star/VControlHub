import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { AppError, ConflictError, isAppError, NotFoundError, ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { getServerLocale } from "@/lib/i18n/server-locale-cookie";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { enqueueJob } from "@/lib/job/service";
import { invalidCustomBackupPaths } from "./vps-backup-presets";
import {
  createVpsBackupSchedule, deleteVpsBackupSchedule, listVpsBackupSchedules, updateVpsBackupSchedule,
} from "./vps-backup-schedule-service";
import { createVpsBackupRecord, deleteVpsBackupRecord, VPS_BACKUP_CREATE_JOB_TYPE } from "./vps-backup-service";

type BackupIntent = { backupType: string; paths?: string[]; scheduleId?: string | null };

async function requireBackupServer(serverId: string, locale: Locale, operation: "trigger" | "retry") {
  const server = await prisma.server.findUnique({
    where: { id: serverId },
    select: { id: true, name: true, enabled: true, teamId: true, operatingSystem: true },
  });
  if (!server) {
    throw new NotFoundError(operation === "retry"
      ? t("vpsBackupApi.errorServerNotFound", locale)
      : apiCopy("apiCopy.server.not.found.d7783f94"));
  }
  if (!server.enabled) throw new ValidationError(t("vpsBackupApi.errorServerDisabled", locale));
  // The presets run POSIX shell commands.
  if (server.operatingSystem === "WINDOWS") throw new ValidationError(t("backend.server.linuxOnly", locale));
  return server;
}

async function enqueueServerBackup(
  server: Awaited<ReturnType<typeof requireBackupServer>>,
  request: BackupIntent | { retryOf: string },
  session: SessionPayload,
  locale: Locale,
) {
  const serverId = server.id;
  const teamId = session.currentTeamId ?? server.teamId ?? null;
  try {
    return await prisma.$transaction(async (tx) => {
      const retry = "retryOf" in request;
      let intent: BackupIntent;
      if (retry) {
        // Serialize admission on the failed source row. The next statement sees the
        // retry committed by a concurrent request, including one already running.
        await tx.$queryRaw`SELECT id FROM vps_backup_records WHERE id = ${request.retryOf} AND "serverId" = ${serverId} FOR UPDATE`;
        const original = await tx.vpsBackupRecord.findFirst({
          where: { id: request.retryOf, serverId },
          select: { status: true, backupType: true, paths: true, scheduleId: true },
        });
        if (!original) throw new NotFoundError(t("vpsBackupApi.errorRecordNotFound", locale));
        if (original.status !== "FAILED") throw new ConflictError(t("vpsBackupApi.errorRetryNotFailed", locale));
        const existing = await tx.job.findFirst({
          where: {
            type: VPS_BACKUP_CREATE_JOB_TYPE, teamId, targetServerId: serverId, status: { in: ["PENDING", "RUNNING"] },
            payload: { path: ["retryOf"], equals: request.retryOf },
            vpsBackupRecord: { serverId, status: { in: ["PENDING", "RUNNING"] } },
          },
          select: { vpsBackupRecord: { select: { id: true, status: true } } },
        });
        if (existing?.vpsBackupRecord) {
          return { recordId: existing.vpsBackupRecord.id, status: existing.vpsBackupRecord.status, backupType: original.backupType, deduped: true };
        }
        intent = original;
      } else {
        intent = request;
      }
      const paths = intent.paths?.length ? { paths: intent.paths } : {};
      const created = await createVpsBackupRecord({
        serverId, backupType: intent.backupType, createdBy: session.userId, ...paths,
        // Retried scheduled backups still follow their schedule's retention.
        ...(intent.scheduleId && { scheduleId: intent.scheduleId }),
      }, tx);
      const job = await enqueueJob({
        type: VPS_BACKUP_CREATE_JOB_TYPE,
        title: retry ? `VPS backup retry: ${intent.backupType} (${server.name})` : `VPS backup: ${intent.backupType} (${server.name})`,
        payload: { recordId: created.id, serverId, teamId, ...paths, ...(retry && { retryOf: request.retryOf }) },
        targetServerId: serverId,
        createdBy: session.userId, teamId, maxAttempts: 1,
      }, tx);
      await tx.vpsBackupRecord.update({ where: { id: created.id }, data: { jobId: job.id } });
      return { recordId: created.id, status: "PENDING", backupType: intent.backupType, deduped: false };
    });
  } catch (cause) {
    if (cause instanceof AppError) throw cause;
    throw new AppError({ code: "INTERNAL_ERROR", message: t("vpsBackupApi.errorTriggerFailed", locale), status: 500, cause });
  }
}

export async function triggerVpsBackup(serverId: string, input: { backupType: string; paths?: string[] }, session: SessionPayload) {
  const locale = await getServerLocale();
  const server = await requireBackupServer(serverId, locale, "trigger");
  if (input.backupType === "custom") {
    if (!input.paths?.length) throw new ValidationError(t("vpsBackupApi.errorCustomPathsRequired", locale));
    const invalid = invalidCustomBackupPaths(input.paths);
    if (invalid.length) throw new ValidationError(t("vpsBackupApi.errorCustomPathsInvalid", locale, { paths: invalid.join(", ") }));
  }
  return (await enqueueServerBackup(server, input, session, locale)).recordId;
}

export async function retryVpsBackup(serverId: string, recordId: string, session: SessionPayload) {
  const locale = await getServerLocale();
  const server = await requireBackupServer(serverId, locale, "retry");
  return enqueueServerBackup(server, { retryOf: recordId }, session, locale);
}

export async function removeServerBackup(serverId: string, recordId: string) {
  const existing = await prisma.vpsBackupRecord.findFirst({
    where: { id: recordId, serverId },
    select: { id: true },
  });
  if (!existing) throw new NotFoundError(apiCopy("apiCopy.record.not.found.60de363f"));
  const locale = await getServerLocale();
  try {
    await deleteVpsBackupRecord(recordId);
  } catch (cause) {
    if (cause instanceof AppError) throw cause;
    throw new AppError({ code: "INTERNAL_ERROR", message: t("vpsBackupApi.errorDeleteRecordFailed", locale), status: 500, cause });
  }
}

export async function listServerBackupSchedules(serverId: string, session: SessionPayload) {
  const server = await prisma.server.findUnique({ where: { id: serverId }, select: { id: true } });
  if (!server) throw new NotFoundError(apiCopy("apiCopy.server.not.found.d7783f94"));
  return listVpsBackupSchedules(serverId, session);
}

async function scheduleMutation<T>(message: string, work: () => Promise<T>) {
  try {
    return await work();
  } catch (cause) {
    if (isAppError(cause)) throw cause;
    throw new AppError({ code: "INTERNAL_ERROR", message, status: 500, cause });
  }
}

export async function addServerBackupSchedule(input: Parameters<typeof createVpsBackupSchedule>[0]) {
  const server = await prisma.server.findUnique({
    where: { id: input.serverId },
    select: { operatingSystem: true },
  });
  if (!server) throw new NotFoundError(apiCopy("apiCopy.server.not.found.d7783f94"));
  const locale = await getServerLocale();
  if (server.operatingSystem === "WINDOWS") throw new ValidationError(t("backend.server.linuxOnly", locale));
  return scheduleMutation(t("vpsBackupApi.errorCreateFailed", locale), () => createVpsBackupSchedule(input));
}

export async function changeServerBackupSchedule(
  serverId: string, scheduleId: string, input: Parameters<typeof updateVpsBackupSchedule>[2], actorId: string,
) {
  const locale = await getServerLocale();
  return scheduleMutation(t("vpsBackupApi.errorUpdateFailed", locale), () => updateVpsBackupSchedule(scheduleId, serverId, input, actorId));
}

export async function removeServerBackupSchedule(serverId: string, scheduleId: string) {
  const existing = await prisma.vpsBackupSchedule.findFirst({
    where: { id: scheduleId, serverId },
    select: { id: true },
  });
  if (!existing) throw new NotFoundError(apiCopy("apiCopy.schedule.not.found.54f9551a"));
  const locale = await getServerLocale();
  return scheduleMutation(t("vpsBackupApi.errorDeleteFailed", locale), () => deleteVpsBackupSchedule(scheduleId, serverId));
}
