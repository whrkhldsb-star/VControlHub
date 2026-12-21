import { z } from "zod";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { serverT } from "@/lib/i18n/server-locale";
import { auditUserAction } from "@/lib/auth/audit-log";
import { toggleServerEnabled } from "@/lib/server/service";
import { profileFailure, refreshProfiles, serverIdFrom, type ServerContext } from "../../mutation";
import { jsonResponse } from "@/lib/http/json-response";

export async function POST(request: Request, context: ServerContext) {
  return withApiRoute(request, {
    permission: "server:write",
    enforceExpectedTeam: true,
    rateLimit: GENERAL_WRITE_LIMIT,
    bodySchema: z.object({ enabled: z.boolean().optional(), approvedHostKeySha256: z.string().optional() }),
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
  }, async ({ session, body }) => {
    const tr = await serverT();
    const serverId = await serverIdFrom(context);
    try {
      const updated = await toggleServerEnabled(serverId, session, body.approvedHostKeySha256 || undefined, body.enabled);
      // Filed under the server's customer, as a profile save is, whichever customer the administrator has selected.
      await auditUserAction(session.userId, "server.toggle", { serverId, enabled: updated.enabled }, undefined, updated.teamId ?? session.currentTeamId);
      refreshProfiles(false);
      const warnings = "onboardingWarnings" in updated && Array.isArray(updated.onboardingWarnings)
        ? updated.onboardingWarnings : [];
      return jsonResponse({
        success: warnings.length > 0
          ? tr("serversPage.action.toggleWithWarnings", { warnings: warnings.join(" ") })
          : tr("serversPage.action.toggleSuccess"),
      });
    } catch (error) {
      return profileFailure(error, tr("serversPage.action.toggleFailed"));
    }
  });
}
