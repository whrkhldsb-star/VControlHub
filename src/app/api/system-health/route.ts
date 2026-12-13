
import { assertPlatformAdmin } from "@/lib/auth/platform-admin-guard";
import { collectSystemHealthChecks } from "@/lib/system-health/service";
import { withApiRoute } from "@/lib/auth/api-guard";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

/** The platform self-check: platform administrators only. */
export async function GET(request: Request) {
  return withApiRoute(request, { permission: "health:read" }, async ({ session }) => {
    assertPlatformAdmin(session);
    return jsonResponse(await collectSystemHealthChecks({ session }));
  });
}
