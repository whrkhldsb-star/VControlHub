import type { Prisma } from "@prisma/client";
import { activeCustomerTeamWhere, serverTeamWhere } from "@/lib/auth/team-scope";
import { classifyCommandRisk, maxRiskLevel, type CommandRiskLevel } from "@/lib/command/risk-classifier";
import { createCommandSchema } from "@/lib/command/schema";
import { prisma } from "@/lib/db";
import { ForbiddenError, NotFoundError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { firstSchemaSentence } from "@/lib/i18n/schema-copy";
import { t } from "@/lib/i18n/service-translations";
import { isPlatformOwnService } from "@/lib/server-services/availability";
import { materializeAutomationProposal } from "./automation-service";
import { assertChatGeneration } from "./chat-generation";
import { withHostedActionMode, type HostedPolicyScopeSource } from "./hosted-action-mode";
import { configRiskFloor, withProtectedReason } from "./hosted-command-evidence";
import { freezeCommandReview } from "./hosted-command-review";
import { prepareConfigChange } from "./hosted-config-change";
import { scheduledTaskRevisionSha256 } from "./hosted-cron";
import { TARGET_ENDPOINTS_PARAM } from "./hosted-endpoint";
import { HOSTED_ENDPOINT_SELECT, hostedEndpointFingerprint, refusalOnServers, type HostedEndpointRow } from "@/lib/command";
import {
  activityReadScope,
  buildAssistantCommandRequestPayload,
  HostedNonDisclosingError,
  HostedServerDisclosureError,
  markNonDisclosingError,
  missingHostedPermission,
  normalizeHostedRollout,
  normalizeHostedServerIds,
  resolveHostedCommandTargets,
  resolveServerId,
  sessionForTeamScope,
  windowsSupportsAction,
  windowsToolUnsupportedMessage,
  type HostedActionSession,
  type HostedCommandTarget,
} from "./hosted-helpers";
import { materializePlaybookProposal } from "./hosted-playbook";
import type { HostedPolicyServer } from "./hosted-policy";
import { HOSTED_TOOLS, type HostedTool } from "./hosted-tools";

/** Rollout keys only a multi-target `execute_command` takes; a single-target card stores none of them. */
const ROLLOUT_ARG_KEYS = ["canaryFirst", "maxConcurrency", "stopOnFailure"] as const;

type FrozenScheduledTask = {
  id: string;
  teamId: string | null;
  approvalRequired: boolean;
  command: string;
  serverIds: string[];
  cronExpression: string | null;
  scheduleType: string | null;
  runAt: Date | null;
};

const FROZEN_TASK_SELECT = {
  id: true, teamId: true, approvalRequired: true, command: true, serverIds: true, cronExpression: true, scheduleType: true, runAt: true,
} as const;

// ── 创建托管操作记录 ──────────────────────────────────────

type HostedActionInput = {
  conversationId: string;
  messageId: string;
  userMessageId?: string;
  leaseToken?: string;
  toolCallId: string;
  tool: HostedTool;
  args: Record<string, unknown>;
  userId: string;
  revalidate?: () => Promise<void>;
  signal?: AbortSignal;
  session: HostedActionSession;
};

async function prepareHostedProposal(input: HostedActionInput) {
  const { tool, session } = input;
  // The tool as the model called it: two tools can share an action type (modify_config / patch_config), and each
  // is checked against its own parameters.
  const definition = HOSTED_TOOLS.find((entry) => entry.name === tool.name && entry.kind !== "page_only") ??
    HOSTED_TOOLS.find((entry) => entry.actionType === tool.actionType)!;
  const properties = definition.parameters.properties as Record<string, { type: string; enum?: string[]; minimum?: number; maximum?: number }>;
  const required = (definition.parameters.required ?? []) as string[];
  // Many models fill every optional parameter they do not use with null ("serverQuery": null). An optional null
  // means "not given"; it used to refuse the whole call as invalid parameters.
  const supplied: Record<string, unknown> = Object.fromEntries(
    Object.entries(input.args).filter(([key, value]) => value !== null || required.includes(key)),
  );
  const parsed = definition.input?.safeParse(supplied);
  if (parsed && !parsed.success) throw new HostedNonDisclosingError(t("backend.ai.invalidActionParameters"));
  const callArgs = parsed?.data ?? supplied;
  if (!parsed && (required.some((key) => !Object.hasOwn(callArgs, key)) || Object.entries(callArgs).some(([key, value]) => {
    if (!Object.hasOwn(properties, key)) return true;
    const field = properties[key]!;
    const type = Array.isArray(value) ? "array" : typeof value;
    if (field.type === "integer") return typeof value !== "number" || !Number.isSafeInteger(value) || value < (field.minimum ?? -Infinity) || value > (field.maximum ?? Infinity);
    return value === null || type !== field.type || (field.enum && !field.enum.includes(String(value)));
  }))) throw new HostedNonDisclosingError(t("backend.ai.invalidActionParameters"));
  // `serverIds` (an ordered multi-target run) and `serverId` / `serverQuery` (one target) exclude each other.
  const multiTarget = tool.actionType === "execute_command" && Object.hasOwn(callArgs, "serverIds");
  if (multiTarget && (Object.hasOwn(callArgs, "serverId") || Object.hasOwn(callArgs, "serverQuery"))) {
    throw new HostedNonDisclosingError(t("backend.ai.multiTargetExclusive"));
  }
  const automation = tool.actionType === "create_automation_task"
    ? await materializeAutomationProposal(callArgs, session)
    : null;
  const playbookProposal = tool.actionType === "run_playbook"
    ? await materializePlaybookProposal(callArgs, session)
    : null;
  let args = automation ?? (playbookProposal ? playbookProposal.params : callArgs);
  if (tool.actionType === "execute_command" && !multiTarget) {
    // A single-target card is stored exactly as before: rollout settings mean nothing to one server.
    args = Object.fromEntries(Object.entries(args).filter(([key]) => !(ROLLOUT_ARG_KEYS as readonly string[]).includes(key)));
  }
  if (tool.actionType === "restart_service" && isPlatformOwnService(String(callArgs.serviceName).trim())) {
    throw new HostedNonDisclosingError(apiCopy("apiCopy.services.platform.own"));
  }
  const needsServer = tool.target === "server";
  let multiTargets: HostedCommandTarget[] | null = null;
  let serverId: string | null = null;
  if (multiTarget) {
    multiTargets = await resolveHostedCommandTargets(normalizeHostedServerIds(callArgs.serverIds), session);
    serverId = multiTargets[0]!.id;
  } else if (needsServer) {
    serverId = await resolveServerId(args, session);
  }
  const resolvedServer = multiTargets ? multiTargets[0]! : serverId ? await prisma.server.findFirst({
    where: { id: serverId, enabled: true, AND: [serverTeamWhere(sessionForTeamScope(session)!, "connect")] },
    // The endpoint fields are what the card freezes (hosted-endpoint.ts): the row shown is the row bound.
    select: { ...HOSTED_ENDPOINT_SELECT, name: true, policyTags: true },
  }) : null;
  if (needsServer && !resolvedServer) throw new HostedNonDisclosingError(t("backend.ai.noServerSpecified"));
  // Windows nodes are Agent-only and run only the tools that have a Windows form; the rest are refused now,
  // with the tools that do work, instead of failing after a person confirmed.
  if (resolvedServer?.operatingSystem === "WINDOWS") {
    // The refusal tells the model the target is a Windows node: an inventory fact, bound to the server so live
    // chat and history show it only while the viewer may still read that server.
    if (!windowsSupportsAction(tool.actionType)) {
      throw new HostedServerDisclosureError(
        windowsToolUnsupportedMessage(tool.actionType),
        [{ id: resolvedServer.id, teamId: resolvedServer.teamId ?? null }],
      );
    }
    if (resolvedServer.managementMode !== undefined && resolvedServer.managementMode !== "AGENT") {
      throw new HostedServerDisclosureError(
        t("backend.ai.windowsRequiresAgent", { name: resolvedServer.name }),
        [{ id: resolvedServer.id, teamId: resolvedServer.teamId ?? null }],
      );
    }
  }
  if (tool.actionType === "execute_command" && resolvedServer && typeof callArgs.command === "string") {
    const targets = multiTargets ?? [resolvedServer];
    const refusal = await refusalOnServers(callArgs.command, targets.map((target) => target.id));
    if (refusal) throw new HostedServerDisclosureError(refusal, targets.map((target) => ({ id: target.id, teamId: target.teamId ?? null })));
  }
  const snapshot = resolvedServer && { id: resolvedServer.id, name: resolvedServer.name, host: resolvedServer.host };
  const teamId = automation
    ? automation.teamId
    : playbookProposal
      ? playbookProposal.teamId
      : resolvedServer
        ? resolvedServer.teamId
        : session.currentTeamId ?? null;
  let params: Record<string, unknown> = { ...args, ...(serverId ? { serverId, serverSnapshot: snapshot } : {}) };
  const readScope = activityReadScope(tool.actionType, session);
  if (readScope) params.readScope = readScope;
  if (multiTargets) {
    const ids = multiTargets.map((target) => target.id);
    params = {
      ...params,
      serverIds: ids,
      serverSnapshots: multiTargets.map(({ id, name, host }) => ({ id, name, host })),
      ...normalizeHostedRollout(callArgs, ids.length),
    };
  }
  if (tool.actionType === "modify_config" && serverId && resolvedServer) {
    // The read-only preview: never a command request, never shown to the model (it stays in params).
    const scope = sessionForTeamScope(session)!;
    const access = serverTeamWhere(scope, "connect");
    const probeServer = await prisma.server.findFirst({
      where: { id: serverId, enabled: true, teamId: resolvedServer.teamId, AND: [access] },
      include: { sshKey: true },
    });
    if (!probeServer) throw new HostedNonDisclosingError(t("backend.ai.serverNotFound"));
    const prepared = await prepareConfigChange({
      args, server: probeServer, teamId: resolvedServer.teamId, access,
      signal: input.signal, revalidate: input.revalidate,
    });
    params = {
      ...params,
      configPath: prepared.path,
      changeId: prepared.changeId,
      expectedBeforeSha256: prepared.expectedBeforeSha256,
      configProtected: prepared.protected,
      configPreview: prepared.preview,
      // A patch: the validated replacements, and the digest their reviewed result must have when they are applied.
      ...(prepared.edits ? { edits: prepared.edits } : {}),
      ...(prepared.patchAfterSha256 ? { patchAfterSha256: prepared.patchAfterSha256 } : {}),
    };
  }
  return { callArgs, automation, playbookProposal, serverId, resolvedServer, multiTargets, teamId, snapshot, params };
}

export async function createHostedAction(input: HostedActionInput) {
  const { conversationId, messageId, tool, userId, session } = input;
  input.signal?.throwIfAborted();
  const missing = missingHostedPermission(session, tool.actionType);
  if (missing) throw markNonDisclosingError(new ForbiddenError(t("backend.ai.permissionDenied.required", { permission: missing })));
  const proposal = await prepareHostedProposal(input);
  const { callArgs, automation, playbookProposal, serverId, resolvedServer, multiTargets, teamId, snapshot } = proposal;
  let { params } = proposal;
  let effectiveRisk: CommandRiskLevel = tool.riskLevel;
  let riskReasons: string[] = [];
  let denylisted = false;
  if (playbookProposal) {
    effectiveRisk = maxRiskLevel(tool.riskLevel, playbookProposal.maxRisk);
    riskReasons = playbookProposal.riskReasons;
  } else if (automation && typeof automation.command === "string") {
    // The card's risk is what its command is (for the operating system it runs on): a read-only check on a schedule is
    // not the same proposal as a destructive one. The card itself is shown in every mode.
    const assessment = classifyCommandRisk(automation.command, automation.operatingSystem);
    effectiveRisk = maxRiskLevel(tool.riskLevel, assessment.level, assessment.denylisted ? "critical" : null);
    riskReasons = assessment.reasons;
    denylisted = assessment.denylisted;
  }
  // A change that could never become a command request (parameters the command builder refuses, a config file
  // too long for one request) was only found out when the person confirmed it. Refused here, it is an answer the
  // model can correct, and nobody is asked to confirm something that cannot run.
  if (serverId && tool.kind !== "read" && tool.target === "server") {
    const payload = await buildAssistantCommandRequestPayload({ tool, args: params, userId, serverId, teamId: resolvedServer?.teamId ?? null });
    const parsed = createCommandSchema.safeParse(payload);
    if (!parsed.success) {
      throw new HostedNonDisclosingError(firstSchemaSentence(parsed.error) ?? t("backend.ai.invalidActionParameters"));
    }
    const commandOperatingSystem = typeof resolvedServer?.operatingSystem === "string" ? resolvedServer.operatingSystem : "LINUX";
    const assessment = classifyCommandRisk(parsed.data.command, commandOperatingSystem);
    params = { ...params, commandRisk: assessment.level, commandOperatingSystem };
    effectiveRisk = configRiskFloor(tool.actionType, params, maxRiskLevel(tool.riskLevel, assessment.level));
    riskReasons = withProtectedReason(tool.actionType, params, assessment.reasons);
    denylisted = assessment.denylisted;
    // Freeze the endpoint of every ordered target, from the rows this proposal resolved: confirming re-reads them
    // under lock and refuses a repointed one.
    const fingerprints = multiTargets
      ? multiTargets.map((target) => target.endpointFingerprint)
      : resolvedServer ? [hostedEndpointFingerprint(resolvedServer as Partial<HostedEndpointRow> & { id: string })] : [];
    params = { ...params, [TARGET_ENDPOINTS_PARAM]: fingerprints };
    if (tool.actionType === "execute_command") params.reviewedCommand = await freezeCommandReview(parsed.data);
  }
  // Server-bound actions are gated by their targets' layered ceiling now. A playbook is gated by the ceiling of
  // every one of its command targets, and resuming a schedule by the ceiling of every target of the task (read
  // under the conversation lock); automations resolve their targets' policy when they create their command
  // requests and tasks (create_automation_task stays available even in plan-only mode, so no ceiling can change
  // what it may propose).
  let frozenTask: FrozenScheduledTask | null = null;
  const readFrozenTask = async (tx: Prisma.TransactionClient) => {
    const task = await tx.scheduledTask.findFirst({
      where: { id: String(callArgs.taskId).trim(), ...activeCustomerTeamWhere(sessionForTeamScope(session)!) },
      select: FROZEN_TASK_SELECT,
    });
    if (!task) throw markNonDisclosingError(new NotFoundError(t("backend.scheduled-task.scheduledTaskNotFound")));
    return task;
  };
  const policyScope: HostedPolicyScopeSource = tool.actionType === "manage_cron" && callArgs.action === "resume"
    ? async (tx) => {
        const task = await readFrozenTask(tx);
        frozenTask = task;
        return { serverIds: Array.isArray(task.serverIds) ? task.serverIds : [] };
      }
    : tool.actionType === "manage_cron"
      ? {}
      : playbookProposal
      ? { servers: playbookProposal.policyServers }
      : multiTargets
        ? { servers: multiTargets }
        : resolvedServer
          ? { servers: [resolvedServer] }
          : {};
  // Resolving a proposal may page through many targets before the card can be written.
  await input.revalidate?.();
  return withHostedActionMode(conversationId, tool.actionType, async (tx) => {
    if (input.userMessageId) await assertChatGeneration(tx, conversationId, input.userMessageId, input.leaseToken);
    input.signal?.throwIfAborted();
    let taskParams: Record<string, unknown> | null = null;
    const task = tool.actionType === "manage_cron"
      ? (frozenTask as FrozenScheduledTask | null) ?? await readFrozenTask(tx)
      : null;
    if (task) {
      taskParams = { taskId: task.id, teamId: task.teamId };
      if (callArgs.action === "resume") {
        if (task.approvalRequired === false) {
          riskReasons = Array.from(new Set([...riskReasons, "medium.resume_unattended_schedule"]));
        }
        // What the person reviews is frozen with the card: resuming re-checks it under the task lock.
        taskParams = {
          ...taskParams,
          reviewedApprovalRequired: task.approvalRequired,
          taskRevisionSha256: scheduledTaskRevisionSha256(task),
        };
      }
    }
    const action = await tx.aiHostedAction.create({
      data: {
        conversationId,
        messageId,
        toolCallId: input.toolCallId,
        serverId,
        ...(multiTargets ? { targetServerIds: multiTargets.map((target) => target.id) } : {}),
        teamId: task ? task.teamId : teamId,
        actionType: tool.actionType,
        actionName: tool.actionName,
        params: JSON.stringify(taskParams ? { ...params, ...taskParams } : params),
        riskLevel: tool.riskLevel,
        effectiveRisk,
        ...(riskReasons.length > 0 ? { riskReasons } : {}),
        autoApproved: tool.kind === "read",
        status: tool.kind === "read" ? "APPROVED" : "PENDING_APPROVAL",
        requesterId: userId,
        approvedAt: tool.kind === "read" ? new Date() : null,
      },
    });
    if (tool.kind !== "read") {
      await tx.aiMessage.create({ data: {
        id: action.id, conversationId, role: "tool", toolCallId: input.toolCallId,
        content: JSON.stringify({ actionId: action.id, status: "PENDING_APPROVAL", pendingApproval: true }),
      } });
    }
    input.signal?.throwIfAborted();
    return { ...action, server: snapshot, effectiveRisk, riskReasons, denylisted };
  }, session, policyScope);
}

/**
 * Insert an action the page itself proposes (no model tool call), e.g. a one-click config rollback. It is
 * created PENDING_APPROVAL under the same live mode / hosting / layered-policy check as a model's card and is
 * then confirmed, approved or rejected through exactly the same paths: it never runs by itself.
 */
export async function createPageHostedAction<TExisting>(input: {
  conversationId: string;
  messageId: string;
  tool: HostedTool;
  params: Record<string, unknown>;
  serverId: string;
  teamId: string | null;
  effectiveRisk: CommandRiskLevel;
  riskReasons: string[];
  session: HostedActionSession;
  policyServers: readonly HostedPolicyServer[];
  /** Runs first inside the transaction (locks, duplicate checks); a returned value is answered instead. */
  beforeCreate?: (tx: Prisma.TransactionClient) => Promise<TExisting | null>;
}) {
  const missing = missingHostedPermission(input.session, input.tool.actionType);
  if (missing) throw new ForbiddenError(t("backend.ai.permissionDenied.required", { permission: missing }));
  return withHostedActionMode(input.conversationId, input.tool.actionType, async (tx) => {
    const existing = input.beforeCreate ? await input.beforeCreate(tx) : null;
    if (existing) return { created: false as const, existing };
    const action = await tx.aiHostedAction.create({
      data: {
        conversationId: input.conversationId,
        messageId: input.messageId,
        toolCallId: null,
        serverId: input.serverId,
        teamId: input.teamId,
        actionType: input.tool.actionType,
        actionName: input.tool.actionName,
        params: JSON.stringify(input.params),
        riskLevel: input.tool.riskLevel,
        effectiveRisk: input.effectiveRisk,
        ...(input.riskReasons.length > 0 ? { riskReasons: input.riskReasons } : {}),
        autoApproved: false,
        status: "PENDING_APPROVAL",
        requesterId: input.session.userId,
        approvedAt: null,
      },
    });
    return { created: true as const, action };
  }, input.session, { servers: input.policyServers });
}
