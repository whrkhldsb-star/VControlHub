import { z } from "zod";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { serverT } from "@/lib/i18n/server-locale";
import { auditUserAction } from "@/lib/auth/audit-log";
import { apiError } from "@/lib/http/api-error";
import { disableServerProfiles } from "@/lib/server/profile-management";
import { MAX_BATCH_DISABLE_SERVERS } from "@/lib/server/batch-limits";
import { refreshProfiles } from "../mutation";
import { jsonResponse } from "@/lib/http/json-response";

const batch = z.object({ serverIds: z.array(z.string().trim().max(128)), enabled: z.boolean().default(false) });

export async function POST(request: Request) {
  return withApiRoute(request, {
    permission: "server:write",
    enforceExpectedTeam: true,
    rateLimit: GENERAL_WRITE_LIMIT,
    bodySchema: batch,
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
  }, async ({ session, body }) => {
    const tr = await serverT();
    const serverIds = [...new Set(body.serverIds.filter(Boolean))];
    if (!serverIds.length) return apiError(400, tr("serversPage.action.batchEmpty"), "VALIDATION_FAILED");
    if (serverIds.length > MAX_BATCH_DISABLE_SERVERS) {
      return apiError(400, tr("serversPage.action.batchTooMany", { count: serverIds.length, max: MAX_BATCH_DISABLE_SERVERS }), "VALIDATION_FAILED");
    }
    if (body.enabled) return apiError(400, tr("serversPage.action.batchEnableIndividual"), "VALIDATION_FAILED");

    const count = await disableServerProfiles(session, serverIds, async (updatedIds) => {
      await auditUserAction(session.userId, "server.batch_toggle", {
        enabled: false, requestedCount: serverIds.length, updatedCount: updatedIds.length, serverIds: updatedIds,
      }, undefined, session.currentTeamId);
      refreshProfiles(false);
    });
    return jsonResponse({ success: tr("serversPage.action.batchDisabled", { count }) });
  });
}
