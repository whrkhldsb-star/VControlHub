import { withServerInUse } from "@/lib/ssh/lifecycle-lock";
/**
 * GET  /api/servers/[id]/vps-backup/records — list VPS backup records
 * POST /api/servers/[id]/vps-backup/records — trigger a manual backup
 *
 * VPS remote backup records + manual trigger.
 */

import { z } from "zod";

import { auditUserAction } from "@/lib/auth/audit-log";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT, GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { triggerVpsBackup } from "@/lib/backup/vps-backup-actions";
import { listVpsBackupRecords } from "@/lib/backup/vps-backup-service";
import { VALID_PRESET_TYPES } from "@/lib/backup/vps-backup-presets";
import { assertServerTeamAccess } from "@/lib/server/team-access";
import { localizeStoredText } from "@/lib/i18n/stored-sentences";
import { jsonResponse } from "@/lib/http/json-response";
import { parseSearchParams } from "@/lib/http/parse-search-params";

export const dynamic = "force-dynamic";

const triggerSchema = z.object({
  backupType: z.enum(VALID_PRESET_TYPES as [string, ...string[]]),
  // Manual custom backups need paths; presets ignore this field.
  paths: z.array(z.string().min(1).max(500)).max(20).optional(),
});

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: serverId } = await params;
  return withApiRoute(
    request,
    { permission: "server:read", optionalTokenPermissions: ["server:ssh", "server:sftp:unrestricted"], rateLimit: GENERAL_READ_LIMIT },
    async ({ session }) => {
      const teamAccess = await assertServerTeamAccess(session, serverId, "read");
      if (!teamAccess.ok) return teamAccess.response;

      const canDownload = sessionHasPermission(session, "server:ssh")
        && sessionHasPermission(session, "server:sftp:unrestricted")
        && (await assertServerTeamAccess(session, serverId, "fileRead")).ok;
      const { page, recordId } = parseSearchParams(
        request,
        z.object({
          page: z.coerce.number().int().min(1).max(1_000_000).default(1),
          recordId: z.string().trim().min(1).max(128).optional(),
        }),
      );
      const pageSize = 50;
      const records = recordId
        ? await listVpsBackupRecords(serverId, session, 1, 0, recordId)
        : await listVpsBackupRecords(serverId, session, pageSize + 1, (page - 1) * pageSize);
      // Why a run failed is often a sentence the worker stored; it is said in the reader's language.
      return jsonResponse({
        canDownload,
        hasMore: !recordId && records.length > pageSize,
        records: records.slice(0, pageSize).map((record) => ({ ...record, errorMessage: localizeStoredText(record.errorMessage) })),
      });
    },
  );
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: serverId } = await params;
  return withApiRoute(
    request,
    { permission: "server:write", rateLimit: GENERAL_WRITE_LIMIT, bodySchema: triggerSchema },
    async ({ session, body }) => withServerInUse(serverId, async () => {
      const teamAccess = await assertServerTeamAccess(session, serverId, "manage");
      if (!teamAccess.ok) return teamAccess.response;

      const recordId = await triggerVpsBackup(serverId, body, session);
      await auditUserAction(
        session.userId,
        "vps-backup.record.trigger",
        { serverId, recordId, backupType: body.backupType },
        undefined, session.currentTeamId);

      return jsonResponse({ recordId, status: "PENDING" }, { status: 202 });
    }),
  );
}
