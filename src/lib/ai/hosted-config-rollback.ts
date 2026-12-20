/**
 * One-click rollback of a completed AI `modify_config` change.
 *
 * The request only PROPOSES the restore: it creates a `rollback_config` hosted action, PENDING_APPROVAL, linked
 * to its source by `params.rollbackOf` (the frozen shape the audit evidence chain reads). The restore then runs
 * only once the requester confirms it on its card, through the same layered approval policy, RBAC, SoD
 * self-review rule and critical acknowledgement as every other AI change. It never runs by itself.
 *
 * Guards: the source must be a COMPLETED `modify_config` in the selected customer, with an applied
 * `result.configChange` and its `backupId`. It is the caller's own, or — so a bad change can be undone when its
 * requester is not around — any requester's in the selected customer when the caller may manage the server
 * (`server:write`) and is a platform administrator (`team:manage`), a command approver (`command:approve`) or may run
 * commands directly (`command:execute`); the rollback card is then the
 * caller's, confirmed under the same policy as their own changes. The server is re-checked (enabled, in scope, Linux); an
 * advisory lock on the source action serializes concurrent requests, and an open rollback of the same source
 * is answered instead of a second one. The restore compares the file against the change's `afterSha256`
 * unless the requester explicitly forces it.
 */
import type { AiHostedAction } from "@prisma/client";

import { auditUserAction } from "@/lib/auth/audit-log";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { serverTeamWhere, teamWhere } from "@/lib/auth/team-scope";
import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { createCommandSchema } from "@/lib/command/schema";
import { classifyCommandRisk, maxRiskLevel } from "@/lib/command/risk-classifier";
import { prisma } from "@/lib/db";
import { BusinessError, ForbiddenError, NotFoundError } from "@/lib/errors";
import { firstSchemaSentence } from "@/lib/i18n/schema-copy";
import { t } from "@/lib/i18n/service-translations";

import { CONFIG_CHANGE_ID_REGEX, SHA256_HEX_REGEX } from "./config-write-policy";
import { classifyConfigWritePath, HOSTED_ENDPOINT_SELECT, hostedEndpointFingerprint } from "@/lib/command";
import { TARGET_ENDPOINTS_PARAM } from "./hosted-endpoint";
import { buildAssistantCommandRequestPayload, missingHostedPermission, sessionForTeamScope, type HostedActionSession } from "./hosted-helpers";
import { projectHostedActionForViewer } from "./hosted-outcome";
import { createPageHostedAction } from "./hosted-service";
import { withHostedServerSnapshot } from "./hosted-snapshot";
import { getToolByActionType } from "./hosted-tools";

export const CONFIG_ROLLBACK_LOCK_NAMESPACE = "ai-config-rollback";

const OPEN_STATUSES = ["PENDING_APPROVAL", "APPROVED", "EXECUTING"] as const;

function record(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export type ConfigRollbackRequest = { force?: boolean; reason?: string };

/**
 * Whether the caller may propose the rollback of a change someone else requested (an emergency undo while its
 * requester is away): they must be able to manage servers at all, and be a platform administrator, a command
 * approver of the customer, or a colleague who may run commands directly (`command:execute`) — a restore of the
 * backup is no more than such a colleague could already run. The source is still looked up inside the caller's
 * selected customer, the target server against their own connect scope, and the proposed restore is confirmed by the
 * caller under the same approval policy as their own changes.
 */
export function mayRollbackOthersConfigChange(session: HostedActionSession): boolean {
  return sessionHasPermission(session, "server:write") &&
    (sessionHasPermission(session, "team:manage") ||
      sessionHasPermission(session, "command:approve") ||
      sessionHasPermission(session, "command:execute"));
}

export async function requestConfigRollback(
  sourceActionId: string,
  session: HostedActionSession,
  options: ConfigRollbackRequest = {},
) {
  const tool = getToolByActionType("rollback_config");
  if (!tool) throw new BusinessError(t("backend.ai.unsupportedActionType"));
  const missing = missingHostedPermission(session, "rollback_config");
  if (missing) throw new ForbiddenError(t("backend.ai.permissionDenied.required", { permission: missing }));
  const scope = sessionForTeamScope(session)!;
  const actionScope = session.currentTeamId ? { teamId: session.currentTeamId } : teamWhere(scope);

  // The requester's own change, or (for a platform administrator or an approver who may manage servers) anyone's
  // in the selected customer.
  const requesterScope = mayRollbackOthersConfigChange(session) ? {} : { requesterId: session.userId };
  const source = await prisma.aiHostedAction.findFirst({
    where: { id: sourceActionId, ...requesterScope, ...actionScope },
  });
  if (!source) throw new NotFoundError(t("backend.ai.rollbackSourceNotFound"));
  if (source.actionType !== "modify_config" || source.status !== "COMPLETED" || !source.serverId) {
    throw new BusinessError(t("backend.ai.rollbackSourceNotApplied"));
  }
  const configChange = record(source.result).configChange;
  const change = configChange && typeof configChange === "object" && !Array.isArray(configChange)
    ? (configChange as Record<string, unknown>)
    : null;
  const backupId = typeof change?.backupId === "string" ? change.backupId : "";
  const classification = classifyConfigWritePath(change?.path);
  if (!change || change.status !== "applied" || !CONFIG_CHANGE_ID_REGEX.test(backupId) || !classification.allowed) {
    throw new BusinessError(t("backend.ai.rollbackNoBackup"));
  }
  const afterSha256 = typeof change.afterSha256 === "string" && SHA256_HEX_REGEX.test(change.afterSha256)
    ? change.afterSha256
    : null;
  const force = options.force === true;
  if (!force && !afterSha256) throw new BusinessError(t("backend.ai.rollbackRequiresForce"));

  // The server is checked again now: still enabled, still this customer's, still reachable by this account.
  const server = await prisma.server.findFirst({
    where: { id: source.serverId, enabled: true, teamId: source.teamId, AND: [serverTeamWhere(scope, "connect")] },
    select: { ...HOSTED_ENDPOINT_SELECT, name: true, policyTags: true },
  });
  if (!server) throw new BusinessError(t("backend.ai.rollbackServerUnavailable"));
  if (server.operatingSystem === "WINDOWS") throw new BusinessError(t("backend.ai.rollbackServerUnavailable"));

  const reason = (options.reason?.trim() || t("backend.ai.rollbackDefaultReason", { path: classification.path })).slice(0, 500);
  // The restore runs on the endpoint reviewed now: confirming re-reads it under lock and refuses a repointed server.
  const fingerprints = [hostedEndpointFingerprint(server)];
  const params: Record<string, unknown> = {
    serverId: server.id,
    serverSnapshot: { id: server.id, name: server.name, host: server.host },
    configPath: classification.path,
    backupId,
    ...(afterSha256 ? { expectedAfterSha256: afterSha256 } : {}),
    force,
    rollbackOf: source.id,
    reason,
    configProtected: classification.protected,
    [TARGET_ENDPOINTS_PARAM]: fingerprints,
  };

  // Refuse now what could never become a command request, as a model's card is refused when proposed.
  const payload = await buildAssistantCommandRequestPayload({
    tool, args: params, userId: session.userId, serverId: server.id, teamId: server.teamId,
  });
  const parsed = createCommandSchema.safeParse(payload);
  if (!parsed.success) throw new BusinessError(firstSchemaSentence(parsed.error) ?? t("backend.ai.invalidActionParameters"));
  const assessment = classifyCommandRisk(parsed.data.command, server.operatingSystem ?? "LINUX");
  let effectiveRisk = maxRiskLevel(tool.riskLevel, assessment.level);
  const riskReasons = [...assessment.reasons];
  if (classification.protected) {
    effectiveRisk = maxRiskLevel(effectiveRisk, "critical");
    if (!riskReasons.includes("high.sensitive_path")) riskReasons.push("high.sensitive_path");
  }

  const outcome = await createPageHostedAction<AiHostedAction>({
    conversationId: source.conversationId,
    messageId: source.messageId,
    tool,
    params: { ...params, commandRisk: assessment.level },
    serverId: server.id,
    teamId: server.teamId,
    effectiveRisk,
    riskReasons,
    session,
    policyServers: [server],
    beforeCreate: async (tx) => {
      // One rollback of a change at a time: concurrent clicks wait here, then find the open one.
      await lockForTransaction(tx, CONFIG_ROLLBACK_LOCK_NAMESPACE, source.id);
      const live = await tx.aiHostedAction.findFirst({
        where: { id: source.id, status: "COMPLETED", ...requesterScope },
        select: { id: true },
      });
      if (!live) throw new BusinessError(t("backend.ai.rollbackSourceNotApplied"));
      const open = await tx.aiHostedAction.findFirst({
        where: {
          conversationId: source.conversationId,
          actionType: "rollback_config",
          status: { in: [...OPEN_STATUSES] },
          params: { contains: `"rollbackOf":${JSON.stringify(source.id)}` },
        },
      });
      return open ?? null;
    },
  });

  const action = outcome.created ? outcome.action : outcome.existing;
  if (outcome.created) {
    await auditUserAction(
      session.userId,
      "ai.hosted-action.update",
      {
        actionId: action.id,
        decision: "rollback_requested",
        rollbackActionId: action.id,
        sourceActionId: source.id,
        // Recorded when the rollback is proposed for another requester's change.
        ...(source.requesterId !== session.userId ? { sourceRequesterId: source.requesterId } : {}),
        backupId,
        actionType: "rollback_config",
        status: action.status,
        force,
      },
      undefined,
      server.teamId,
    );
  }
  // The card (a new one, or the open one answered instead) goes back through the live-authorized projection every
  // read uses: never more of it than the caller may see now.
  return { created: outcome.created, action: await projectHostedActionForViewer(withHostedServerSnapshot(action), session) };
}
