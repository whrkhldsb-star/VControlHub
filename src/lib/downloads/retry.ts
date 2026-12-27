import { Prisma } from "@prisma/client";
import type { SessionPayload } from "@/lib/auth/session";
import { rawServerScope } from "@/lib/auth/team-scope";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { assertStorageAccess } from "@/lib/storage";
import { lockDirectEndpoint } from "./direct-identity";
import { DownloadOutcomeError } from "./outcome-error";
import type { readDownloadForRetry } from "./service";

export type DownloadRetry = Awaited<ReturnType<typeof readDownloadForRetry>>;

/** DNS and quota checks can take time. Hold the original task, drive and binding until the new job commits. */
export async function lockDownloadRetry(
  tx: Prisma.TransactionClient, session: SessionPayload, retry: DownloadRetry, relativePath: string, locale: Locale,
) {
  const { storageNodeId, serverId } = retry.body;
  const drive = retry.agentRootIdentity
    ? Prisma.sql`JOIN agent_file_shares a ON a."serverId" = s.id AND a."rootIdentity" = ${retry.agentRootIdentity}
        JOIN "StorageNode" n ON n.id = a."storageNodeId"`
    : Prisma.sql`JOIN "StorageNode" n ON n."serverId" = s.id`;
  const [source] = await tx.$queryRaw<{ id: string }[]>`
    SELECT d.id FROM download_tasks d JOIN servers s ON d."serverId" = s.id
    ${drive}
    WHERE d.id = ${retry.taskId} AND d."updatedAt" = ${retry.updatedAt} AND d.status IN ('FAILED', 'CANCELLED')
      AND s.id = ${serverId} AND s.enabled AND n.id = ${storageNodeId} AND n."basePath" = ${retry.basePath}
      AND d."teamId" IS NOT DISTINCT FROM ${retry.teamId}
      AND s."teamId" IS NOT DISTINCT FROM d."teamId" AND n."teamId" IS NOT DISTINCT FROM d."teamId"
      AND ${rawServerScope(session, "canRead")} AND ${rawServerScope(session, "canConnect")}
    FOR SHARE`;
  if (!source || (retry.directEndpoint && !await lockDirectEndpoint(tx, serverId, storageNodeId, retry.directEndpoint))) {
    throw new DownloadOutcomeError("CONFLICT", t("apiDownloads.retryUnavailable", locale));
  }
  for (const operation of ["read", "write"] as const) {
    const access = await assertStorageAccess({ session, storageNodeId, relativePath, operation }, tx);
    if (!access.allowed) throw new DownloadOutcomeError("FORBIDDEN", t("apiDownloads.retryUnavailable", locale));
  }
}
