import { z } from "zod";
import { auditUserAction } from "@/lib/auth/audit-log";
import { withApiRoute } from "@/lib/auth/api-guard";
import { jsonResponse } from "@/lib/http/json-response";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { pairFileShare } from "@/lib/storage/agent-file-queue";
import { storageNodeId, type NodeContext } from "../../node-mutation";

export async function POST(request: Request, context: NodeContext) {
  return withApiRoute(request, {
    permission: "storage:manage-node",
    enforceExpectedTeam: true,
    bodySchema: z.object({ fileAgentStopped: z.boolean().optional(), confirmDigest: z.string().max(128).optional() }).optional(),
    rateLimit: GENERAL_WRITE_LIMIT,
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
  }, async ({ session, body }) => {
    const id = await storageNodeId(context);
    const token = await pairFileShare(id, session, body);
    await auditUserAction(session.userId, "storage.agent.pair", { storageNodeId: id }, undefined, session.currentTeamId);
    return jsonResponse({ token }, { headers: { "Cache-Control": "no-store" } });
  });
}
