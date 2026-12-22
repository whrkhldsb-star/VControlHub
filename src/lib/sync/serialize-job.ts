import type { SyncJob } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SyncSessionScope } from "./service-crud";

type Endpoint = { id: string; name: string; host: string };
export function serializeSyncJob(j: SyncJob & { sourceServer: Endpoint | null; targetServer: Endpoint | null; _count?: { syncLogs: number }; lastSyncError?: string | null }, session: SyncSessionScope) {
  const canSeeHost = sessionHasPermission(session, "server:read") || sessionHasPermission(session, "storage:manage-node");
  const endpoint = (e: Endpoint | null) => e && { id: e.id, name: e.name, host: canSeeHost ? e.host : null };
  return {
    id: j.id, name: j.name, teamId: j.teamId, sourceServerId: j.sourceServerId, targetServerId: j.targetServerId,
    sourcePath: j.sourcePath, targetPath: j.targetPath, syncType: j.syncType, status: j.status, schedule: j.schedule,
    deleteOrphans: j.deleteOrphans, compress: j.compress, lastSyncAt: j.lastSyncAt?.toISOString() ?? null,
    lastSyncResult: j.lastSyncResult, lastSyncError: j.lastSyncError ?? null, cancelRequestedAt: j.cancelRequestedAt?.toISOString() ?? null,
    sourceServer: endpoint(j.sourceServer), targetServer: endpoint(j.targetServer),
    ...(j._count && { logCount: j._count.syncLogs }), createdAt: j.createdAt.toISOString(),
  };
}
