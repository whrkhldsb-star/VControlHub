/** GET /api/ai/hosted-actions — the assistant's cards waiting for a decision that the viewer may see. */
import { jsonResponse } from "@/lib/http/json-response";

import { getPendingActions } from "@/lib/ai/hosted-service";
import { HOSTED_CHAT_TOKEN_PERMISSIONS } from "@/lib/ai/hosted-tools";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withApiRoute(request, { permission: "ai:chat", optionalTokenPermissions: HOSTED_CHAT_TOKEN_PERMISSIONS, rateLimit: GENERAL_READ_LIMIT }, async ({ session }) => {
    const actions = await getPendingActions(session);
    return jsonResponse({ actions });
  });
}
