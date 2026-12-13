import { revalidatePath } from "next/cache";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { checkStorageNodeHealth } from "@/lib/storage/service";
import { nodeFailure, storageNodeId, type NodeContext } from "../../node-mutation";
import { jsonResponse } from "@/lib/http/json-response";

export async function POST(request: Request, context: NodeContext) {
  return withApiRoute(request, {
    permission: "storage:manage-node",
    enforceExpectedTeam: true,
    rateLimit: GENERAL_WRITE_LIMIT,
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
  }, async ({ session }) => {
    const id = await storageNodeId(context);
    try {
      const health = await checkStorageNodeHealth(id, session);
      revalidatePath("/storage");
      revalidatePath("/files");
      const label = health.healthStatus === "HEALTHY"
        ? t("storagePage.action.healthCheckCompletedHealthy")
        : t("storagePage.action.healthCheckCompletedError");
      const status = health.transport ? `${label} · ${health.transport}` : label;
      return jsonResponse({ success: t("storagePage.action.healthCheckCompleted", { status }), health });
    } catch (error) {
      return nodeFailure(error, t("storagePage.action.healthCheckFailed"));
    }
  });
}
