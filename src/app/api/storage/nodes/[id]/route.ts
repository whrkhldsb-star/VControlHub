import { z } from "zod";
import { auditUserAction } from "@/lib/auth/audit-log";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { updateStorageNodeSchema } from "@/lib/storage/schema";
import { deleteStorageNode, updateStorageNode } from "@/lib/storage/service";
import { nodeFailure, refreshStorage, storageNodeId, type NodeContext } from "../node-mutation";
import { jsonResponse } from "@/lib/http/json-response";

// Validate the submitted fields here. The service validates the full configuration with the current driver.
const changes = z.object(updateStorageNodeSchema.shape).omit({ storageNodeId: true, password: true }).strict();

export async function PATCH(request: Request, context: NodeContext) {
  return withApiRoute(request, {
    permission: "storage:manage-node",
    enforceExpectedTeam: true,
    rateLimit: GENERAL_WRITE_LIMIT,
    bodySchema: changes,
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
  }, async ({ session, body }) => {
    const id = await storageNodeId(context);
    try {
      const node = await updateStorageNode({ ...body, storageNodeId: id }, session);
      await auditUserAction(session.userId, "storage.node.update", { storageNodeId: id }, undefined, session.currentTeamId);
      refreshStorage();
      const resetGateway = body.directAccessMode && body.directAccessMode !== "PROXY" && node.directAccessMode === "PROXY";
      return jsonResponse({ success: resetGateway ? t("storagePage.action.gatewayReset") : t("storagePage.action.updateNodeSuccess") });
    } catch (error) {
      return nodeFailure(error, t("storagePage.action.updateNodeFailed"));
    }
  });
}

export async function DELETE(request: Request, context: NodeContext) {
  return withApiRoute(request, {
    permission: "storage:manage-node",
    enforceExpectedTeam: true,
    rateLimit: GENERAL_WRITE_LIMIT,
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
  }, async ({ session }) => {
    const id = await storageNodeId(context);
    try {
      await deleteStorageNode(id, session);
      await auditUserAction(session.userId, "storage.node.delete", { storageNodeId: id }, undefined, session.currentTeamId);
      refreshStorage();
      return jsonResponse({ success: t("storagePage.action.deleteNodeSuccess") });
    } catch (error) {
      return nodeFailure(error, t("storagePage.action.deleteNodeFailed"));
    }
  });
}
