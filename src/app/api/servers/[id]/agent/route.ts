import { z } from "zod";
import { apiOk, withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { serverT } from "@/lib/i18n/server-locale";
import { auditUserAction } from "@/lib/audit/service";
import { apiError } from "@/lib/http/api-error";
import { revalidatePath } from "next/cache";
import { serverProfileTeamWhere } from "@/lib/auth/team-scope";
import { findManagedProfile } from "@/lib/server/profile-management";
import { agentUpdateSource } from "@/lib/server/agent/unified-config";
import { serverIdFrom, type ServerContext } from "../../mutation";

export async function POST(request: Request, context: ServerContext) {
  return withApiRoute(request, {
    permission: "server:write",
    enforceExpectedTeam: true,
    rateLimit: GENERAL_WRITE_LIMIT,
    bodySchema: z.discriminatedUnion("operation", [
      z.object({ operation: z.enum(["reinstall", "install-command"]) }),
      z.object({ operation: z.literal("unified-config"), update: agentUpdateSource.optional() }),
    ]),
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
  }, async ({ session, body }) => {
    const tr = await serverT();
    const serverId = await serverIdFrom(context);
    const current = await findManagedProfile(serverId, session);
    if (!current) return apiError(404, tr("serversPage.action.notFound"), "NOT_FOUND");

    if (body.operation === "unified-config") {
      const { prepareUnifiedAgentInstall } = await import("@/lib/server/agent-service");
      const installation = await prepareUnifiedAgentInstall(serverId, session, body.update);
      return apiOk(installation, { headers: { "Cache-Control": "private, no-store" } });
    }

    if (body.operation === "install-command") {
      const { prepareWindowsAgentInstall } = await import("@/lib/server/agent-service");
      const { installCommand } = await prepareWindowsAgentInstall(serverId, current.teamId, serverProfileTeamWhere(session));
      await auditUserAction(session.userId, "server.agent_install_command", { serverId }, undefined, session.currentTeamId);
      // The one-time command contains the newly issued token.
      return Response.json({ success: tr("serversPage.action.agentCommandIssued"), installCommand }, {
        headers: { "Cache-Control": "private, no-store" },
      });
    }

    const { isLocalHostLiteral } = await import("@/lib/server/service-internals");
    if (current.operatingSystem === "WINDOWS" || current.managementMode !== "AGENT" || isLocalHostLiteral(current.host)) {
      return apiError(400, tr("serversPage.agent.reinstallUnavailable"), "VALIDATION_FAILED");
    }
    const { installServerAgent } = await import("@/lib/server/agent-service");
    await installServerAgent(serverId, current.teamId, serverProfileTeamWhere(session));
    await auditUserAction(session.userId, "server.agent_reinstall", { serverId }, undefined, session.currentTeamId);
    revalidatePath("/servers");
    return Response.json({ success: tr("serversPage.agent.reinstalled") });
  });
}
