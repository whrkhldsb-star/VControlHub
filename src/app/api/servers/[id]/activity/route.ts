import { withApiRoute } from "@/lib/auth/api-guard";
import { hasBearerAuthorization } from "@/lib/auth/bearer-token";
import { jsonResponse } from "@/lib/http/json-response";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { getServerActivity } from "@/lib/server/activity";

export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiRoute(request, {
    permission: "server:read",
    optionalTokenPermissions: ["command:read", "command:approve", "notification:manage"],
    rateLimit: GENERAL_READ_LIMIT,
  }, async ({ session }) => {
    const { id } = await params;
    // On-call access belongs to the signed-in account. A token needs its own notification scope.
    const activity = await getServerActivity(session, id, !hasBearerAuthorization(request));
    return jsonResponse({ activity });
  });
}
