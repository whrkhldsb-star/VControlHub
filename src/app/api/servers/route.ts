import { auditUserAction } from "@/lib/audit/service";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { serverT } from "@/lib/i18n/server-locale";
import { createServerProfile } from "@/lib/server/service";
import { profileFailure, refreshProfiles } from "./mutation";
import { createTarget, newProfile, profileSchema } from "./profile-input";

export async function POST(request: Request) {
  return withApiRoute(request, {
    permission: "server:write",
    enforceExpectedTeam: true,
    rateLimit: GENERAL_WRITE_LIMIT,
    bodySchema: profileSchema,
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
  }, async ({ session: actor, body }) => {
    const tr = await serverT();
    const session = await createTarget(actor, body.targetTeamId, tr);
    try {
      const created = await createServerProfile(newProfile(body, session), session);
      await auditUserAction(session.userId, "server.create", {
        serverId: created.id, name: body.name, host: body.host,
      }, undefined, session.currentTeamId);
      refreshProfiles();
      const success = created.enabled === false
        ? tr("serversPage.action.createDraftSaved", {
            details: created.draftReason || tr("serversPage.action.connectionNotReady"),
          })
        : created.onboardingWarnings.length > 0
          ? tr("serversPage.action.createWithWarnings", { warnings: created.onboardingWarnings.join(" ") })
          : tr("serversPage.action.createSuccess");
      return Response.json({ success }, { status: 201 });
    } catch (error) {
      return profileFailure(error, tr("serversPage.action.createFailed"));
    }
  });
}
