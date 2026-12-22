import { z } from "zod";
import { withApiRoute } from "@/lib/auth/api-guard";
import { jsonResponse } from "@/lib/http/json-response";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { serverT } from "@/lib/i18n/server-locale";
import { auditUserAction } from "@/lib/auth/audit-log";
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
      z.object({ operation: z.enum(["reinstall", "install-command", "native-install-command", "update-native-agent"]) }),
      z.object({ operation: z.literal("unified-config"), update: agentUpdateSource.optional() }),
      // Write fences left by an unmounted or replaced share. The first call answers 409 with their count and
      // digest; the second confirms that the old file Agent stopped, with that digest.
      z.object({
        operation: z.literal("resolve-orphaned-file-fences"),
        fileAgentStopped: z.boolean().optional(),
        confirmDigest: z.string().max(128).optional(),
      }),
      // Jobs the current Agent will never report. The same two calls: count and digest first, then the
      // confirmation that their commands no longer run, with that digest.
      z.object({
        operation: z.literal("resolve-unknown-outcome-agent-jobs"),
        remoteWorkStopped: z.boolean().optional(),
        confirmDigest: z.string().max(128).optional(),
      }),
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
      return jsonResponse(installation, { headers: { "Cache-Control": "private, no-store" } });
    }

    if (body.operation === "resolve-orphaned-file-fences") {
      const { resolveOrphanedFileWrites } = await import("@/lib/storage/agent-file-queue");
      const resolved = await resolveOrphanedFileWrites(serverId, session, body);
      return jsonResponse(resolved, { headers: { "Cache-Control": "private, no-store" } });
    }

    if (body.operation === "resolve-unknown-outcome-agent-jobs") {
      const { resolveUnknownOutcomeAgentJobs } = await import("@/lib/server/agent/unknown-outcome");
      const resolved = await resolveUnknownOutcomeAgentJobs(serverId, session, body);
      return jsonResponse(resolved, { headers: { "Cache-Control": "private, no-store" } });
    }

    if (body.operation === "native-install-command") {
      const { prepareNativeWindowsAgentInstall } = await import("@/lib/server/agent-service");
      const { installCommand, expiresAt } = await prepareNativeWindowsAgentInstall(serverId, session, current.teamId);
      // The one-time command contains the newly staged credential; the audit entry was written with it.
      return jsonResponse({ success: tr("serversPage.action.agentCommandIssued"), installCommand, expiresAt }, {
        headers: { "Cache-Control": "private, no-store" },
      });
    }

    if (body.operation === "update-native-agent") {
      const { updateNativeWindowsAgent } = await import("@/lib/server/agent-service");
      await updateNativeWindowsAgent(serverId, session);
      return jsonResponse({ success: tr("serversPage.windows.updateStarted") });
    }

    if (body.operation === "install-command") {
      const { prepareWindowsAgentInstall } = await import("@/lib/server/agent-service");
      const { installCommand, expiresAt } = await prepareWindowsAgentInstall(serverId, current.teamId, serverProfileTeamWhere(session));
      await auditUserAction(session.userId, "server.agent_install_command", { serverId }, undefined, current.teamId ?? session.currentTeamId);
      // The one-time command contains the newly issued token.
      return jsonResponse({ success: tr("serversPage.action.agentCommandIssued"), installCommand, expiresAt }, {
        headers: { "Cache-Control": "private, no-store" },
      });
    }

    const { isLocalHostLiteral } = await import("@/lib/server/service-internals");
    if (current.operatingSystem === "WINDOWS" || current.managementMode !== "AGENT" || isLocalHostLiteral(current.host)) {
      return apiError(400, tr("serversPage.agent.reinstallUnavailable"), "VALIDATION_FAILED");
    }
    const { installServerAgent } = await import("@/lib/server/agent-service");
    await installServerAgent(serverId, current.teamId, serverProfileTeamWhere(session));
    await auditUserAction(session.userId, "server.agent_reinstall", { serverId }, undefined, current.teamId ?? session.currentTeamId);
    revalidatePath("/servers");
    return jsonResponse({ success: tr("serversPage.agent.reinstalled") });
  });
}
