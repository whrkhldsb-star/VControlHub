import { z } from "zod";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { readQuickServiceJobStates } from "@/lib/quick-service/job-status-query";
import { jsonResponse } from "@/lib/http/json-response";

export async function POST(request: Request) {
  return withApiRoute(request, {
    permission: "docker:manage",
    enforceExpectedTeam: true,
    rateLimit: GENERAL_READ_LIMIT,
    bodySchema: z.object({ jobIds: z.array(z.string().max(128)).max(1000) }),
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
  }, async ({ session, body }) => {
    const jobs = await readQuickServiceJobStates(body.jobIds, session);
    return jsonResponse({ jobs }, { headers: { "Cache-Control": "private, no-store" } });
  });
}
