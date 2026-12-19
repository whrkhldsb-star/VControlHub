import "server-only";

import { sessionHasPermission } from "@/lib/auth/authorization";
import { requireSession } from "@/lib/auth/require-session";
import { ForbiddenError } from "@/lib/errors";
import { apiCopy, withApiCopyLocale } from "@/lib/i18n/api-copy";
import { getServerLocale } from "@/lib/i18n/server-locale-cookie";
import { listServerProfiles } from "@/lib/server/service";
import { listStorageNodes } from "@/lib/storage/service";

export async function getStorageFormOptions() {
  return withApiCopyLocale(await getServerLocale(), async () => {
    // The sync page admits writers and the node manager admits storage administrators.
    const session = await requireSession();
    if (
      !sessionHasPermission(session, "storage:write") &&
      !sessionHasPermission(session, "storage:manage-node")
    ) {
      throw new ForbiddenError(apiCopy("apiCopy.insufficient.permissions.37e6815b"));
    }
    const [servers, nodes] = await Promise.all([
      sessionHasPermission(session, "server:read") ? listServerProfiles(session) : Promise.resolve([]),
      listStorageNodes(session, "write"),
    ]);
    const nodeIds = new Set(nodes.map(node => node.id));
    return {
      servers: servers.map((server) => ({
        id: server.id,
        name: server.name,
        host: server.host,
        operatingSystem: server.operatingSystem,
        canPairFileAgent: server.enabled && server.managementMode === "AGENT" && server.teamId === session.currentTeamId,
        storageNodeId: server.storageNode && nodeIds.has(server.storageNode.id) ? server.storageNode.id : null,
      })),
      nodes: nodes.map((node) => ({
        id: node.id,
        name: node.name,
        driver: node.driver,
      })),
    };
  });
}
