import { z } from "zod";
import { withApiRoute } from "@/lib/auth/api-guard";
import { isGlobalTeamManager, teamWhere } from "@/lib/auth/team-scope";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { readQuickServiceJobStates } from "@/lib/quick-service/job-status-query";

export async function POST(request: Request) {
  return withApiRoute(request, {
    permission: "docker:manage",
    enforceExpectedTeam: true,
    rateLimit: GENERAL_READ_LIMIT,
    bodySchema: z.object({ jobIds: z.array(z.string().max(128)).max(1000) }),
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
  }, async ({ session, body }) => {
    const admin = isGlobalTeamManager(session);
    const jobs = await readQuickServiceJobStates(body.jobIds, {
      userId: session.userId,
      seesEveryError: admin,
      // A platform administrator can follow hub-host jobs while viewing any customer.
      scope: admin ? {} : { OR: [{ createdBy: session.userId }, teamWhere(session)] },
    });
    return Response.json({ jobs }, { headers: { "Cache-Control": "private, no-store" } });
  });
}
