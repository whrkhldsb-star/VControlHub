import { withServerLifecycleLock } from "@/lib/ssh/lifecycle-lock";
import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * POST /api/servers/[id]/sftp/rename — rename a file/directory on remote server
 */

import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { renameEntry } from "@/lib/ssh/sftp-service";
import { renameSchema } from "@/lib/ssh/sftp-schema";
import { loadEnabledServerForSftp } from "@/lib/ssh/server-target";
import { assertSftpPathAccess } from "@/lib/ssh/sftp-access-control";
import { auditUserAction } from "@/lib/auth/audit-log";
import { assertServerTeamAccess } from "@/lib/server/team-access";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withApiRoute(
    request,
    {
      permission: "server:ssh",
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: apiCopy("apiCopy.sftp.rename.failed.50877aa6"),
      bodySchema: renameSchema,
    },
    async ({ body, session }) => {
      const { id } = await params;
      return withServerLifecycleLock(id, async () => {
        const teamAccess = await assertServerTeamAccess(session, id, "fileWrite");
        if (!teamAccess.ok) return teamAccess.response;
        const target = await loadEnabledServerForSftp(id, teamAccess.server.teamId, teamAccess.server, request.signal);
        await assertSftpPathAccess({ session, serverId: id, paths: [body.oldPath, body.newPath], mutation: true, target, signal: request.signal });
        await renameEntry(id, body.oldPath, body.newPath, target.ssh);
        await auditUserAction(session.userId, "sftp.rename", { serverId: id, oldPath: body.oldPath, newPath: body.newPath }, undefined, session.currentTeamId);
        return jsonResponse({ success: true, oldPath: body.oldPath, newPath: body.newPath });
      });
    },
  );
}
