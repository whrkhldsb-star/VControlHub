
import { getJobBacklogMetrics } from "@/lib/job/metrics";
import { withApiRoute } from "@/lib/auth/api-guard";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withApiRoute(request, { permission: "audit:read" }, async ({ session }) => {
    // Scope metrics to the caller's team (admins still see all via teamWhere).
    const metrics = await getJobBacklogMetrics(session);
    return jsonResponse({ metrics });
  });
}
