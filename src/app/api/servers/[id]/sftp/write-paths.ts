import type { z } from "zod";
import { auditUserAction } from "@/lib/auth/audit-log";
import type { SessionPayload } from "@/lib/auth/session";
import { jsonResponse } from "@/lib/http/json-response";
import { assertServerTeamAccess } from "@/lib/server/team-access";
import { withServerLifecycleLock } from "@/lib/ssh/lifecycle-lock";
import { loadEnabledServerForSftp } from "@/lib/ssh/server-target";
import { assertSftpPathAccess } from "@/lib/ssh/sftp-access-control";
import type { mkdirSchema, renameSchema } from "@/lib/ssh/sftp-schema";
import { makeDirectory, renameEntry } from "@/lib/ssh/sftp-service";

type PathWrite = z.infer<typeof mkdirSchema> | z.infer<typeof renameSchema>;

export function writeSftpPaths(serverId: string, session: SessionPayload, body: PathWrite, signal: AbortSignal) {
  return withServerLifecycleLock(serverId, async () => {
    const access = await assertServerTeamAccess(session, serverId, "fileWrite");
    if (!access.ok) return access.response;
    const target = await loadEnabledServerForSftp(serverId, access.server.teamId, access.server, signal);
    const mkdir = "path" in body;
    const paths = mkdir ? [body.path] : [body.oldPath, body.newPath];
    await assertSftpPathAccess({ session, serverId, paths, mutation: true, target, signal });
    if (mkdir) await makeDirectory(serverId, body.path, target.ssh);
    else await renameEntry(serverId, body.oldPath, body.newPath, target.ssh);
    await auditUserAction(session.userId, mkdir ? "sftp.mkdir" : "sftp.rename", { serverId, ...body }, undefined, session.currentTeamId);
    return jsonResponse({ success: true, ...body });
  });
}
