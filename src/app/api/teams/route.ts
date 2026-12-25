import { apiCopy } from "@/lib/i18n/api-copy";

import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { createTeamSchema } from "@/lib/team/schema";
import { createTeam, listTeamsForSession } from "@/lib/team/service";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

/** Administrators: all customers; customer accounts: their own customer. */
export async function GET(request: Request) {
  return withApiRoute(request, { permission: "team:read" }, async ({ session }) => {
    return jsonResponse(await listTeamsForSession(session));
  });
}

export async function POST(request: Request) {
  return withApiRoute(
    request,
    { permission: "team:manage", rateLimit: GENERAL_WRITE_LIMIT, bodySchema: createTeamSchema, errorMessage: apiCopy("apiCopy.failed.to.create.team.workspace.cbc63c23") },
    async ({ session, body }) => jsonResponse({ success: true, team: await createTeam(body, session) }),
  );
}
