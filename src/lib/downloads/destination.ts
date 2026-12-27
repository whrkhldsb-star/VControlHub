import { directEndpointChanged } from "./direct-identity";

/** Fields safe to pass to the downloads client for a selected drive. */
export const downloadDriveSelect = {
  id: true, name: true, basePath: true, driver: true, host: true, port: true,
  directAccessMode: true, publicBaseUrl: true, directAccessExpiresSeconds: true,
} as const;

export function selectedDownloadDrive<N extends { id: string }>(
  server: { storageNode: N | null; agentFileShares?: { node: N }[] },
  agentId?: string | null,
  directId?: string | null,
) {
  if (agentId) return server.agentFileShares?.find(share => share.node.id === agentId)?.node ?? null;
  if (directId && server.storageNode?.id !== directId) return null;
  return server.storageNode;
}

/** Present only this task's drive to existing ACL, listing and transfer code. */
export function resolveTaskDrive<T extends { agentStorageNodeId?: string | null; directStorageNodeId?: string | null; server: {
  storageNode: { id: string } | null; agentFileShares?: { node: { id: string } }[];
} }>(task: T): T {
  if (!task.server) return task;
  task.server.storageNode = selectedDownloadDrive(task.server, task.agentStorageNodeId, task.directStorageNodeId);
  delete task.server.agentFileShares;
  return task;
}

/** Re-pairing keeps the node and its ACL, but a path on the new root is not the downloaded file. */
export function resolveDownloadView<T extends {
  agentStorageNodeId: string | null;
  agentRootIdentity: string | null;
  directStorageNodeId: string | null;
  transferManifest?: unknown;
  server: Parameters<typeof directEndpointChanged>[0]["server"] & {
    storageNode: { id: string; basePath: string | null } | null;
    agentFileShares: { node: { id: string }; rootIdentity: string | null }[];
  };
}>(task: T) {
  const { agentStorageNodeId, agentRootIdentity } = task;
  const destinationChanged = agentStorageNodeId ? (
    !agentRootIdentity?.startsWith("v2:") ||
    !task.server?.agentFileShares?.some(share => share.node.id === agentStorageNodeId && share.rootIdentity === agentRootIdentity)
  ) : directEndpointChanged(task);
  return { ...resolveTaskDrive(task), destinationChanged };
}
