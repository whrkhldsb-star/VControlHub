import { sessionHasPermission } from "@/lib/auth/authorization";
import { ForbiddenError } from "@/lib/errors";
import { withServerInUse } from "@/lib/ssh/lifecycle-lock";
/**
 * GET /api/servers/[id]/vps-backup/records/[recordId]/download — download a VPS backup archive
 *
 * VPS remote backup file download.
 * Streams the local artifact to the client: a .tar.gz, or an .sql.gz for the
 * database presets.
 */

import { withApiRoute } from "@/lib/auth/api-guard";
import { buildContentDisposition } from "@/lib/http/content-disposition";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { openVpsBackupDownload } from "@/lib/backup/vps-backup-download";
import { assertServerTeamAccess } from "@/lib/server/team-access";

export const dynamic = "force-dynamic";
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string; recordId: string }> },
) {
  const { id: serverId, recordId } = await params;
  return withApiRoute(
    request,
    { permission: "server:ssh", optionalTokenPermissions: ["server:sftp:unrestricted"], rateLimit: GENERAL_WRITE_LIMIT },
    async ({ session }) => withServerInUse(serverId, async () => {
      if (!sessionHasPermission(session, "server:sftp:unrestricted")) throw new ForbiddenError();
      const teamAccess = await assertServerTeamAccess(session, serverId, "fileRead");
      if (!teamAccess.ok) return teamAccess.response;

      const { body, filename, size, offsite } = await openVpsBackupDownload(serverId, recordId);
      return new Response(body, {
        headers: {
          "Content-Type": "application/gzip",
          "Content-Disposition": buildContentDisposition("attachment", filename),
          "Cache-Control": "no-store",
          ...(size !== undefined && { "Content-Length": String(size) }),
          ...(offsite && { "X-VCH-Backup-Source": "offsite" }),
        },
      });
    }),
  );
}
