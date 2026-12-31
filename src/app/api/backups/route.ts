import { t } from "@/lib/i18n/service-translations";
import { localizeStoredText } from "@/lib/i18n/stored-sentences";
import { apiCopy } from "@/lib/i18n/api-copy";
import { z } from "zod";

import { withApiRoute } from "@/lib/auth/api-guard";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { listRecoveryPoints } from "@/lib/backup/recovery-points";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { listBackupRecords, listCompletedBackupOptions, runBackupRecord } from "@/lib/backup/service";
import { enqueueBackupCreation } from "@/lib/backup/manual-jobs";
import { backupRecordDto } from "@/lib/backup/record-dto";
import { createBackupSchema } from "@/lib/backup/schema";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { createReadStream } from "node:fs";
import { buildContentDisposition } from "@/lib/http/content-disposition";
import { nodeStreamToWeb } from "@/lib/http/node-to-web-stream";
import { deleteBackupRecord, openBackupArtifact } from "@/lib/backup/record-actions";

import { BusinessError, ForbiddenError } from "@/lib/errors";
import { serverT } from "@/lib/i18n/server-locale";
import { publishOperationTasksUpdated } from "@/lib/notification/operation-task-events";
import { auditUserAction } from "@/lib/auth/audit-log";
import { jsonResponse } from "@/lib/http/json-response";
export const dynamic = "force-dynamic";

const backupIdQuerySchema = z.object({ id: z.string().trim().min(1).max(128) });
const backupDownloadQuerySchema = z.object({ download: z.string().trim().min(1).max(128) });

export async function GET(request: Request) {
  // `?download=<id>`: the artifact of one completed backup. A backup holds the database and the
  // files it was made of, so it is for those who may restore one, not for every reader of the list.
  if (new URL(request.url).searchParams.has("download")) return downloadBackup(request);
  if (new URL(request.url).searchParams.get("view") === "recovery") {
    return withApiRoute(request, {
      permission: "backup:read", optionalTokenPermissions: ["server:read"], rateLimit: GENERAL_READ_LIMIT,
    }, async ({ session }) => {
      if (!sessionHasPermission(session, "server:read")) throw new ForbiddenError();
      const { page } = parseSearchParams(request, z.object({ page: z.coerce.number().int().min(1).max(1_000_000).default(1) }));
      return jsonResponse(await listRecoveryPoints(session, page, request.signal));
    });
  }
  return withApiRoute(request, { permission: "backup:read" }, async ({ session }) => {
    if (new URL(request.url).searchParams.get("view") === "completed") {
      const { after } = parseSearchParams(request, z.object({ after: z.string().trim().min(1).max(128).optional() }));
      return jsonResponse(await listCompletedBackupOptions(session, after));
    }
    const backups = await listBackupRecords(session);
    return jsonResponse({
      backups: backups.map(backup => ({ ...backup, errorMessage: localizeStoredText(backup.errorMessage) })),
      summary: backups.policySummary,
    });
  });
}

function downloadBackup(request: Request) {
  return withApiRoute(
    request,
    { permission: "backup:restore", rateLimit: GENERAL_READ_LIMIT, errorMessage: apiCopy("apiCopy.backup.downloadFailed") },
    async ({ session }) => {
      const { download: id } = parseSearchParams(request, backupDownloadQuerySchema);
      const artifact = await openBackupArtifact({ id, session });
      await auditUserAction(session.userId, "backup.download", { backupId: artifact.record.id, size: artifact.size }, undefined, artifact.record.teamId ?? null);
      const stream = createReadStream(artifact.fullPath);
      return new Response(nodeStreamToWeb(stream), {
        headers: {
          "content-type": artifact.fileName.endsWith(".gz") ? "application/gzip" : "application/octet-stream",
          "content-length": String(artifact.size),
          "content-disposition": buildContentDisposition("attachment", artifact.fileName),
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
          "content-security-policy": "sandbox; default-src 'none'; frame-ancestors 'none'",
        },
      });
    },
  );
}

/**
 * DELETE ?id=<id>: a finished backup and its file. Only the retention clean-up could remove one; a
 * failed or voided record, or a completed backup nobody wants, stayed in the list until it aged out.
 */
export async function DELETE(request: Request) {
  return withApiRoute(
    request,
    { permission: "backup:create", rateLimit: GENERAL_WRITE_LIMIT, errorMessage: apiCopy("apiCopy.backup.deleteFailed") },
    async ({ session }) => {
      const { id } = parseSearchParams(request, backupIdQuerySchema);
      const result = await deleteBackupRecord({ id, session });
      await auditUserAction(session.userId, "backup.delete", {
        backupId: result.id,
        type: result.type,
        status: result.status,
        filePath: result.filePath,
        file: result.outcome,
      }, undefined, result.teamId ?? null);
      return jsonResponse({ deleted: true, id: result.id, file: result.outcome });
    },
  );
}

export async function POST(request: Request) {
  return withApiRoute(request, {
    permission: "backup:create",
    rateLimit: GENERAL_WRITE_LIMIT,
    errorStatus: 500,
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
    bodySchema: createBackupSchema,
  }, async ({ session, body }) => {
    const { wait } = parseSearchParams(
      request,
      z.object({
        wait: z
          .string()
          .optional()
          .transform((value) => value === "1"),
      }),
    );
    if (wait) {
      const backup = await runBackupRecord({ type: body.type, createdBy: session.userId, note: body.note, teamId: null });
      // runBackupRecord returns FAILED records without throwing — surface as BusinessError.
      if (backup.status !== "COMPLETED") {
        throw new BusinessError(localizeStoredText(backup.errorMessage)?.slice(0, 500) || t("backend.stored.backupEndedAs", { status: t(`backend.stored.backupStatus.${backup.status}`) }));
      }
      await auditUserAction(session.userId, "backup.create", { backupId: backup.id }, undefined, null);
      return jsonResponse({ backup: { ...backupRecordDto(backup), errorMessage: localizeStoredText(backup.errorMessage) } }, { status: 201 });
    }

    const tr = await serverT();
    const title = tr("backupsPage.action.jobTitle", { type: tr(`backupsPage.action.typeLabel.${body.type}`) });
    const { backup, jobId, deduped } = await enqueueBackupCreation(body, session.userId, title);
    if (!deduped) {
      publishOperationTasksUpdated({ source: "backup", ownerUserId: session.userId, teamId: null });
      publishOperationTasksUpdated({ source: "job", ownerUserId: session.userId, teamId: null });
      await auditUserAction(session.userId, "backup.create", {
        backupId: backup.id,
        jobId,
        async: true,
      }, undefined, null);
    }
    // The same backup still waiting: 200 with it, not a second 202.
    return jsonResponse({ backup, jobId, taskId: `job:${jobId}`, deduped }, { status: deduped ? 200 : 202 });
  });
}
