import type { z } from "zod";
import { writeAuditLog } from "@/lib/auth/audit-log";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { serverProfileTeamWhere } from "@/lib/auth/team-scope";
import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";
import { BusinessError, ForbiddenError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { withServerLifecycleLock } from "@/lib/ssh/lifecycle-lock";
import { stageUnifiedAgentToken } from "./identity";
import {
  buildLinuxAgentRecoveryUnit, buildLinuxAgentUnit, buildLinuxAgentUpdateUnit, buildWindowsAgentTask,
} from "@/lib/agent-install/service-templates";
import { agentHubOrigin, buildUnifiedAgentConfig, type agentUpdateSource } from "./unified-config";

export function prepareUnifiedAgentInstall(
  serverId: string, session: SessionPayload, update?: z.infer<typeof agentUpdateSource>,
) {
  if (!sessionHasPermission(session, "server:write")) {
    throw new ForbiddenError(apiCopy("apiCopy.insufficient.permissions.37e6815b"));
  }
  const hub = agentHubOrigin.safeParse(config.app.baseUrl);
  if (!hub.success) throw new BusinessError(t("backend.server.agentHubOrigin"));
  return withServerLifecycleLock(serverId, () => prisma.$transaction(async tx => {
    const staged = await stageUnifiedAgentToken(tx, serverId, serverProfileTeamWhere(session));
    const windows = staged.operatingSystem === "WINDOWS";
    const agentConfig = buildUnifiedAgentConfig({
      hub: hub.data, control: { token: staged.token },
      ...(update && { update: {
        ...update, enabled: true, serviceManager: windows ? "windows-task" : "systemd", serviceName: "vch-agent",
      } }),
    });
    await writeAuditLog({
      actorType: "USER", actorId: session.userId, teamId: staged.teamId, action: "server.agent_handover_staged",
      severity: "WARNING", detail: { serverId, expiresAt: staged.expiresAt },
    }, tx);
    return {
      config: agentConfig,
      expiresAt: staged.expiresAt,
      service: windows ? buildWindowsAgentTask("vch-agent", Boolean(update)) : buildLinuxAgentUnit("vch-agent"),
      ...(update && !windows && { updateService: buildLinuxAgentUpdateUnit(), recoveryService: buildLinuxAgentRecoveryUnit() }),
    };
  }));
}
