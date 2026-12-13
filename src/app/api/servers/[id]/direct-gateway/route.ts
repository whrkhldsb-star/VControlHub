import { z } from "zod";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { serverT } from "@/lib/i18n/server-locale";
import { auditUserAction } from "@/lib/auth/audit-log";
import { setServerDirectGatewayEnabled } from "@/lib/server/service";
import { refreshProfiles, serverIdFrom, type ServerContext } from "../../mutation";
import { jsonResponse } from "@/lib/http/json-response";

const gateway = z.object({
  enabled: z.boolean(),
  protocol: z.enum(["http", "https"]).default("http"),
  domain: z.string().trim().optional(),
});

export async function PATCH(request: Request, context: ServerContext) {
  return withApiRoute(request, {
    permission: "server:write",
    enforceExpectedTeam: true,
    rateLimit: GENERAL_WRITE_LIMIT,
    bodySchema: gateway,
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
  }, async ({ session, body }) => {
    const tr = await serverT();
    const serverId = await serverIdFrom(context);
    const { enabled, protocol } = body;
    const publicDomain = enabled && protocol === "https" ? body.domain || null : null;
    await setServerDirectGatewayEnabled(serverId, enabled, {
      publicProtocol: protocol,
      publicListen: enabled ? true : undefined,
      publicDomain,
    }, session);
    await auditUserAction(session.userId, "server.direct_gateway.toggle", {
      serverId, enabled, protocol, publicDomain,
    }, undefined, session.currentTeamId);
    refreshProfiles();
    return jsonResponse({
      success: tr(enabled ? "serversPage.action.directGatewayEnabled" : "serversPage.action.directGatewayDisabled"),
    });
  });
}
