import { sessionHasPermission } from "@/lib/auth/authorization";
import { isGlobalTeamManager, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { getStorageAccessCapabilities, getStorageAccessCapabilityKey } from "@/lib/storage";
import { taskTargetRelativePath } from "./route-helpers";

const STORAGE_CAPABILITY_BATCH_SIZE = 4_000;
export type DownloadDestination = { targetPath: string | null; storageNode: { id: string; basePath: string } | null };

/**
 * Evaluate read accessibility for a batch of download tasks/tuples using a
 * single chunked `getStorageAccessCapabilities` call instead of per-row queries.
 * Invalid/null relative paths are rejected before batching.
 */
async function downloadCapabilities(items: DownloadDestination[], session: TeamSession) {
  if (items.length === 0) return [];
  const fullSession = { username: "", mustChangePassword: false, ...session };
  const resolved: Array<{ key: string; storageNodeId: string; relativePath: string } | null> =
    items.map((item) => {
      if (!item.storageNode || !item.targetPath) return null;
      const relativePath = taskTargetRelativePath({
        targetPath: item.targetPath,
        server: { storageNode: item.storageNode },
      });
      if (relativePath === null) return null;
      const key = getStorageAccessCapabilityKey({
        storageNodeId: item.storageNode.id,
        relativePath,
      });
      if (!key) return null;
      return { key, storageNodeId: item.storageNode.id, relativePath };
    });

  const uniqueTargets = new Map<string, { storageNodeId: string; relativePath: string }>();
  for (const entry of resolved) {
    if (entry) uniqueTargets.set(entry.key, { storageNodeId: entry.storageNodeId, relativePath: entry.relativePath });
  }
  const caps: Awaited<ReturnType<typeof getStorageAccessCapabilities>> = new Map();
  const targetList = [...uniqueTargets.values()];
  for (let i = 0; i < targetList.length; i += STORAGE_CAPABILITY_BATCH_SIZE) {
    const chunk = targetList.slice(i, i + STORAGE_CAPABILITY_BATCH_SIZE);
    const chunkCaps = await getStorageAccessCapabilities({
      session: fullSession,
      targets: chunk,
    });
    for (const [k, v] of chunkCaps) caps.set(k, v);
  }

  return resolved.map((entry) => entry && caps.get(entry.key));
}

export async function evaluateDownloadTargetsReadable(items: DownloadDestination[], session: TeamSession): Promise<boolean[]> {
  return (await downloadCapabilities(items, session)).map(cap => Boolean(cap?.canRead));
}

/** A task can be read from its directory. Changing it also requires a connection to its server. */
export async function downloadPermissions(
  items: Array<DownloadDestination & { downloadTask: { serverId?: string; status?: string; server?: { enabled?: boolean } } }>,
  session: TeamSession,
) {
  const caps = await downloadCapabilities(items, session);
  const write = sessionHasPermission(session, "storage:write");
  const candidates = new Set<string>();
  const permissions = items.map(({ downloadTask: { serverId, status, server } }, index) => {
    const cap = caps[index];
    if (!cap?.canRead) return null;
    const retryDisabled = server?.enabled === false && (status === "FAILED" || status === "CANCELLED");
    const canControl = write && Boolean(serverId) && cap.canWrite && !retryDisabled;
    const canDelete = write && Boolean(serverId) && cap.canDelete;
    if (serverId && (canControl || canDelete)) candidates.add(serverId);
    return { canControl, canDelete };
  });
  if (!candidates.size || isGlobalTeamManager(session)) return permissions;

  const servers = await prisma.server.findMany({
    where: { id: { in: [...candidates] }, ...serverTeamWhere(session, "connect") },
    select: { id: true },
  });
  const connectable = new Set(servers.map(server => server.id));
  return permissions.map((permission, index) => {
    const serverId = items[index]?.downloadTask.serverId;
    if (!permission || (serverId && connectable.has(serverId))) return permission;
    return { canControl: false, canDelete: false };
  });
}
