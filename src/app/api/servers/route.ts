import { auditUserAction } from "@/lib/auth/audit-log";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { serverSummaries } from "@/lib/operations/server-inventory";
import { getServerInventory } from "@/lib/server/inventory";
import { apiCopy } from "@/lib/i18n/api-copy";
import { serverT } from "@/lib/i18n/server-locale";
import { createServerProfile } from "@/lib/server/service";
import { profileFailure, refreshProfiles } from "./mutation";
import { createTarget, newProfile, profileSchema } from "./profile-input";
import { jsonResponse } from "@/lib/http/json-response";

export async function GET(request: Request) {
  return withApiRoute(request, { permission: "server:read", rateLimit: GENERAL_READ_LIMIT }, async ({ session }) => {
    const { query, status, operatingSystem, mode, page } = Object.fromEntries(new URL(request.url).searchParams);
    const inventory = await getServerInventory(session, { query, status, operatingSystem, mode, page });
    return jsonResponse({
      servers: await serverSummaries(session, inventory.servers),
      total: inventory.stats.matching, page: inventory.query.page, pageSize: inventory.pageSize,
    });
  });
}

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
      const windows = created.operatingSystem === "WINDOWS";
      const warnings = created.onboardingWarnings.join(" ");
      const success = windows
        ? [tr("serversPage.windows.rdpSaved"), warnings].filter(Boolean).join(" ")
        : created.enabled === false
        ? tr("backend.server.onboarding.sshDraft", {
            reason: created.draftReason || tr("serversPage.action.connectionNotReady"),
          })
        : created.onboardingWarnings.length > 0
          ? tr("serversPage.action.createWithWarnings", { warnings })
          : tr("serversPage.action.createSuccess");
      return jsonResponse({
        success,
        serverId: created.id,
        warning: Boolean(warnings || !created.enabled),
        directRdp: windows && created.managementMode === "DIRECT",
        commandReady: !windows && created.enabled && created.onboardingStatus === "READY",
      }, { status: 201 });
    } catch (error) {
      return profileFailure(error, tr("serversPage.action.createFailed"));
    }
  });
}
