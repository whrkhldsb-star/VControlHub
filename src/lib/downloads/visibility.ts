import type { TeamSession } from "@/lib/auth/team-scope";
import { getStorageAccessCapabilities, getStorageAccessCapabilityKey } from "@/lib/storage";
import { taskTargetRelativePath } from "./route-helpers";

const STORAGE_CAPABILITY_BATCH_SIZE = 4_000;
export type DownloadDestination = { targetPath: string | null; storageNode: { id: string; basePath: string } | null };

/**
 * Evaluate read accessibility for a batch of download tasks/tuples using a
 * single chunked `getStorageAccessCapabilities` call instead of per-row queries.
 * Invalid/null relative paths are rejected before batching.
 */
export async function downloadCapabilities(items: DownloadDestination[], session: TeamSession) {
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
