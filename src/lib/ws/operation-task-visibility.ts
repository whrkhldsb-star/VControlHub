import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import type { OperationTaskInvalidationPayload } from "@/lib/notification/operation-task-events";
import { getStorageAccessCapabilities, getStorageAccessCapabilityKey } from "@/lib/storage";
import { visibleSyncPaths } from "@/lib/sync/service-crud";

function sessionCanReceiveOperationTaskSource(
  session: SessionPayload,
  source: OperationTaskInvalidationPayload["source"],
): boolean {
  if (!sessionHasPermission(session, "task:read")) return false;
  switch (source) {
    case "command":
      return sessionHasPermission(session, "command:read");
    case "download":
    case "sync":
      return sessionHasPermission(session, "storage:read");
    case "backup":
      return sessionHasPermission(session, "backup:read");
    case "deployment":
      return sessionHasPermission(session, "deploy:read");
    case "job":
    default:
      return true;
  }
}

export async function sessionCanSeeOperationTaskEvent(
  session: SessionPayload,
  event: OperationTaskInvalidationPayload,
): Promise<boolean> {
  if (!sessionCanReceiveOperationTaskSource(session, event.source)) return false;

  const isGlobalAdmin = isGlobalTeamManager(session);
  const allCustomersView = isGlobalAdmin && !session.currentTeamId;
  if (!allCustomersView) {
    if (!event.teamId || session.currentTeamId !== event.teamId) return false;
  }

  const canReadTeamTasks = sessionHasPermission(session, "team:manage");
  if (!canReadTeamTasks && event.ownerUserId !== session.userId) {
    return false;
  }

  // Storage timing side-channel defense (INV-WS1): when a viewer lacks
  // global/node-manage bypass, verify storage path visibility before sending
  // even a payload-free invalidation notice — failing CLOSED if scope fields are absent.
  if (event.source === "download") {
    if (!isGlobalAdmin && !sessionHasPermission(session, "storage:manage-node")) {
      if (!event.storageNodeId || event.targetPath === undefined) return false;
      const key = getStorageAccessCapabilityKey({
        storageNodeId: event.storageNodeId,
        relativePath: event.targetPath ?? "",
      });
      if (!key) return false;
      const caps = await getStorageAccessCapabilities({
        session,
        targets: [{ storageNodeId: event.storageNodeId, relativePath: event.targetPath ?? "" }],
      });
      if (!caps.get(key)?.canRead) return false;
    }
  } else if (event.source === "sync") {
    if (
      event.sourceServerId &&
      event.targetServerId &&
      event.sourcePath &&
      event.targetPath
    ) {
      const isVisible = await visibleSyncPaths(
        [
          {
            sourceServerId: event.sourceServerId,
            targetServerId: event.targetServerId,
            sourcePath: event.sourcePath,
            targetPath: event.targetPath,
          },
        ],
        session,
      );
      if (
        !isVisible({
          sourceServerId: event.sourceServerId,
          targetServerId: event.targetServerId,
          sourcePath: event.sourcePath,
          targetPath: event.targetPath,
        })
      ) {
        return false;
      }
    } else if (!isGlobalAdmin && !sessionHasPermission(session, "storage:manage-node")) {
      return false;
    }
  }

  return true;
}
