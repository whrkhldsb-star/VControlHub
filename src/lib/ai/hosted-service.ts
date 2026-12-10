import { createHash } from "node:crypto";
import { createdBeforeCursor } from "@/lib/http/page-cursor";
/**
 * AI 托管服务 — 处理 AI 发起的 VPS 操作
 *
 * 流程：
 * 1. AI 返回 tool_call → 解析工具名和参数
 * 2. 安全操作（autoApproved）→ 直接执行 → 返回结果给 AI
 * 3. 变更操作 → 依据会话模式（ASSISTED/AUTO/FULL_AUTO）与平台审批策略：
 *    - AUTO / FULL_AUTO 允许时内联创建 CommandRequest 并执行回传真实结果
 *    - 否则在 /ai 展示确认卡片；用户确认后按权限与策略内联执行或转 /requests 审批
 */

import { assertChatGeneration } from "./chat-generation";
import {
  collectHostedActionServerIds,
  sanitizeHostedActionForVisibleServers,
} from "./hosted-snapshot";
import type { AiAutomationMode, Prisma } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { verifiedBearerTokenId } from "@/lib/auth/bearer-token";
import type { RoleKey } from "@/lib/auth/rbac";
import { activeCustomerTeamWhere, playbookTeamWhere, serverTeamWhere, teamWhere } from "@/lib/auth/team-scope";
import { auditUserAction } from "@/lib/audit/service";
import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import type { PlaybookStep } from "@/lib/playbook/types";
import { createCommandRequest } from "@/lib/command/service";
import { createCommandSchema } from "@/lib/command/schema";
import { maskSecretsOnly, truncateHeadTail } from "@/lib/command/output-masker";
import { decideCommandApproval, type CommandDecisionSource } from "@/lib/command/approval-policy";
import { mayReviewCommandRequest, maySelfReviewCommands } from "@/lib/command/review-scope";
import { classifyCommandRisk, classifyCommandRiskForTargets, maxRiskLevel, type CommandRiskLevel } from "@/lib/command/risk-classifier";
import { prisma } from "@/lib/db";
import { BusinessError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import {
  playbookDefinitionSha256,
  lockReviewedPlaybookRisk,
  playbookRiskInputsSha256,
  renderPlaybookCommands,
  playbookReviewSteps,
  type PlaybookRiskTarget,
} from "@/lib/playbook/execution-definition";
import { scheduledTaskRevisionSha256 } from "./hosted-cron";
import { actionDisclosure, ASSISTANT_ORIGIN_SELECT, cardSourceDependencies, evaluateDisclosureDependencies, loadServerDisclosureGrants } from "./hosted-disclosure";
import {
  assertFrozenHostedEndpoints,
  HOSTED_ENDPOINT_SELECT,
  hostedEndpointFingerprint,
  type HostedEndpointRow,
  TARGET_ENDPOINTS_PARAM,
} from "./hosted-endpoint";
import { deserializeDialect } from "@/lib/ssh/os-dialect";
import { isProtectedConfigAction, requiresConfigExplicitAck } from "./config-write-policy";
import { prepareConfigChange } from "./hosted-config-change";
import { applyHostedCronChange } from "./hosted-cron";
import { hostedActionTargetIds, resolveHostedPolicies, type HostedPolicyServer } from "./hosted-policy";
import { runHostedServerCommand } from "./hosted-transport";
import { buildCommand, parseReadFileOutput } from "./hosted-command-builder";
export { buildCommand } from "./hosted-command-builder";
import { getToolByName, HOSTED_TOOLS, toolAvailableInMode, type HostedTool } from "./hosted-tools";
import { executeServerlessQuery } from "./hosted-safe-queries";
import { decideAiAutoExecution, MODE_RANK, resolveEffectiveAutomationMode } from "./execution-mode";
import { countTurnAutomaticMutations } from "./turn-budget";
import { projectCommandOutcomeToHostedAction } from "./hosted-outcome";
import { t } from "@/lib/i18n/service-translations";
import { executeAutomationProposal, materializeAutomationProposal, scheduledAutomationTaskId } from "./automation-service";
import { firstSchemaSentence } from "@/lib/i18n/schema-copy";

import {
  buildAssistantCommandRequestPayload,
  HostedNonDisclosingError,
  HostedServerDisclosureError,
  isHostedActionType,
  markNonDisclosingError,
  missingHostedPermission,
  normalizeHostedRollout,
  normalizeHostedServerIds,
  permissionDeniedMessage,
  requiredPermissionForAction,
  resolveHostedCommandTargets,
  resolvePlaybookId,
  resolveServerId,
  SERVERLESS_ACTION_TYPES,
  sessionForTeamScope,
  windowsSupportsAction,
  windowsToolUnsupportedMessage,
  type HostedActionExecutionContext,
  type HostedActionSession,
  type HostedCommandTarget,
} from "./hosted-helpers";

/** Which servers' layered policy governs a hosted action: loaded rows, or ids to load. */
type HostedPolicyScope = { servers?: readonly HostedPolicyServer[]; serverIds?: readonly string[] };
/** A scope read inside the mode transaction (after the conversation lock), e.g. a task's targets under its row lock. */
type HostedPolicyScopeSource = HostedPolicyScope | ((tx: Prisma.TransactionClient) => Promise<HostedPolicyScope>);

/** Rollout keys only a multi-target `execute_command` takes; a single-target card stores none of them. */
const ROLLOUT_ARG_KEYS = ["canaryFirst", "maxConcurrency", "stopOnFailure"] as const;

export { isProtectedConfigAction };

/** Risk floor a config change carries beyond its classified command (protected files are critical). */
function configRiskFloor(actionType: string, params: Record<string, unknown>, risk: CommandRiskLevel): CommandRiskLevel {
  return isProtectedConfigAction(actionType, params) ? maxRiskLevel(risk, "critical") : risk;
}

function withProtectedReason(actionType: string, params: Record<string, unknown>, reasons: readonly string[]): string[] {
  if (!isProtectedConfigAction(actionType, params) || reasons.includes("high.sensitive_path")) return [...reasons];
  return [...reasons, "high.sensitive_path"];
}

export type { HostedActionSession } from "./hosted-helpers";

interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

interface ParsedToolCall {
  toolCallId: string;
  tool: HostedTool;
  args: Record<string, unknown>;
}

// ── 解析 tool_call ────────────────────────────────────────

export function parseToolCall(tc: ToolCall): ParsedToolCall | null {
  const tool = getToolByName(tc.function.name);
  if (!tool) return null;

  let args: Record<string, unknown>;
  try {
    args = JSON.parse(tc.function.arguments);
  } catch {
    return null;
  }

  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  return { toolCallId: tc.id, tool, args };
}

/**
 * The playbook is chosen when the action is proposed, not when it is confirmed: the card names the playbook that will
 * run (it used to carry whatever name the model wrote, matched loosely at confirm time to the most recently updated
 * one), and a name that fits none or several comes back to the model as an error to correct.
 */
function playbookTargets(steps: Prisma.JsonValue) {
  if (!Array.isArray(steps)) return [];
  return [...new Set(steps.flatMap((step) => {
    if (!step || typeof step !== "object" || Array.isArray(step) || step.type !== "run_command") return [];
    const config = step.config;
    if (!config || typeof config !== "object" || Array.isArray(config) || !Array.isArray(config.serverIds)) return [];
    return config.serverIds.filter((id): id is string => typeof id === "string");
  }))].sort();
}

type PlaybookTargetRow = PlaybookRiskTarget;

/** The command targets of a playbook the actor may connect to, with what risk and policy resolution read. */
async function loadPlaybookTargets(
  ids: readonly string[],
  session: HostedActionSession,
  db: Pick<Prisma.TransactionClient, "server"> = prisma,
): Promise<PlaybookTargetRow[] | null> {
  if (ids.length === 0) return [];
  const rows = await db.server.findMany({
    where: { id: { in: [...ids] }, enabled: true, AND: [serverTeamWhere(sessionForTeamScope(session)!, "connect")] },
    select: { ...HOSTED_ENDPOINT_SELECT, policyTags: true },
  });
  const list = Array.isArray(rows) ? rows : [];
  if (list.length !== ids.length) return null;
  return list.map((row) => ({
    ...row,
    teamId: row.teamId ?? null,
    operatingSystem: row.operatingSystem ?? "LINUX",
    policyTags: Array.isArray(row.policyTags) ? row.policyTags : [],
  }));
}

/**
 * Risk of a playbook run as it will execute: every run_command step rendered with its variables (the executor's
 * renderer), classified for the operating system of each of its targets. Returns the digest of those inputs.
 */
function assessPlaybookRun(steps: readonly PlaybookStep[], targets: readonly PlaybookTargetRow[]) {
  const operatingSystems = new Map(targets.map((target) => [target.id, target.operatingSystem]));
  const rendered = renderPlaybookCommands(steps);
  let maxRisk: CommandRiskLevel = "medium";
  const reasons = new Set<string>();
  for (const entry of rendered) {
    const assessment = classifyCommandRiskForTargets(entry.command, entry.serverIds.map((id) => operatingSystems.get(id) ?? "LINUX"));
    // A denylisted command is critical whatever else it is: it always needs the critical acknowledgement.
    maxRisk = maxRiskLevel(maxRisk, assessment.level, assessment.denylisted ? "critical" : null);
    for (const reason of assessment.reasons) reasons.add(reason);
  }
  return { maxRisk, riskReasons: [...reasons], riskInputsSha256: playbookRiskInputsSha256(rendered, new Map(targets.map(row => [row.id, row]))) };
}

async function materializePlaybookProposal(
  args: Record<string, unknown>,
  session: HostedActionSession,
): Promise<{
  params: Record<string, unknown>; maxRisk: CommandRiskLevel; riskReasons: string[]; teamId: string | null;
  policyServers: PlaybookTargetRow[];
}> {
  const playbook = await resolvePlaybookId(args, session);
  if (!playbook?.enabled || !Array.isArray(playbook.steps)) throw new HostedNonDisclosingError(t("backend.ai.playbookNotFoundOrOutsideTeamScope"));
  const { assertPlaybookCommandStepsInScope } = await import("@/lib/playbook/service");
  const steps = playbook.steps as unknown as PlaybookStep[];
  try {
    await assertPlaybookCommandStepsInScope(steps, sessionForTeamScope(session));
  } catch (error) {
    // A local refusal (no command:execute, a step target outside the caller's scope) is fixed copy the model can
    // act on; a database or unexpected failure stays unmarked and fails closed.
    if (error instanceof ForbiddenError || error instanceof ValidationError) throw markNonDisclosingError(error);
    throw error;
  }
  const targetServerIds = playbookTargets(playbook.steps);
  const targets = await loadPlaybookTargets(targetServerIds, session);
  if (!targets) throw new HostedNonDisclosingError(t("backend.ai.automationSelectedTargetsUnavailable"));
  const assessment = assessPlaybookRun(steps, targets);
  const chainRetry = playbook.chainRetry;
  return {
    params: {
      ...args,
      playbookId: playbook.id,
      playbookName: playbook.name,
      targetServerIds,
      ...(steps.length ? {
        reviewChainRetry: chainRetry,
        reviewSteps: playbookReviewSteps(steps, sessionHasPermission(session, "playbook:read")),
      } : {}),
      // What is reviewed is bound to what runs: the queue compares both digests under the playbook lock.
      definitionSha256: playbookDefinitionSha256({ steps: playbook.steps, chainRetry, teamId: playbook.teamId ?? null }),
      riskInputsSha256: assessment.riskInputsSha256,
    },
    maxRisk: assessment.maxRisk,
    riskReasons: assessment.riskReasons,
    teamId: playbook.teamId ?? null,
    policyServers: targets,
  };
}

// ── 创建托管操作记录 ──────────────────────────────────────

/**
 * Inside a transaction: hold the conversation row (FOR SHARE) and require the live mode — bounded by the layered
 * policy ceiling of the targets in `policyScope`, strictest across all of them — to still offer this tool. Used where
 * a card is created or claimed and again where a playbook run is queued or a schedule resumed, under their locks.
 */
async function assertHostedActionModeInTransaction(
  tx: Prisma.TransactionClient,
  conversationId: string,
  actionType: string,
  session?: HostedActionSession,
  policyScope?: HostedPolicyScopeSource,
) {
  // A mode switch (or platform ceiling change) and the creation or claim of a card must agree on their order.
  // Hold the conversation row only for this write, before any external execution.
  const [conversation] = await tx.$queryRaw<
    Array<{ hostingEnabled: boolean; automationMode: AiAutomationMode; automationModeExpiresAt?: Date | null }>
  >`SELECT "hostingEnabled", "automationMode", "automationModeExpiresAt" FROM ai_conversations WHERE id = ${conversationId} FOR SHARE`;
  if (!conversation) throw markNonDisclosingError(new NotFoundError(t("backend.ai.conversationNotFound")));
  if (!conversation.hostingEnabled) throw new HostedNonDisclosingError(t("backend.ai.hostingDisabled"));
  const tool = HOSTED_TOOLS.find((entry) => entry.actionType === actionType);
  if (!tool) throw new HostedNonDisclosingError(t("backend.ai.unsupportedActionType"));
  const assertMode = async (scope: HostedPolicyScope | undefined) => {
    // The layered policy of this action's targets: its ceiling (strictest across them) caps the mode too.
    const scoped = await resolveHostedPolicies({ ...scope, fresh: true });
    const resolved = resolveEffectiveAutomationMode({
      requestedMode: conversation.automationMode,
      expiresAt: conversation.automationModeExpiresAt ?? null,
      policies: scoped.platform,
      targetPolicies: scoped.policies,
      session: session ?? { userId: "", roles: [] },
      viaToken: session ? Boolean(verifiedBearerTokenId(session)) : false,
    });
    if (!toolAvailableInMode(tool, resolved.effectiveMode)) {
      throw new HostedNonDisclosingError(t("apiAiChat.toolUnavailableInPlanMode", { name: tool.name }));
    }
  };
  if (typeof policyScope === "function") {
    // Targets read under a lock: refuse on the conversation's own mode first, before anything is read or locked.
    await assertMode(undefined);
    await assertMode(await policyScope(tx));
  } else {
    await assertMode(policyScope);
  }
}

function withHostedActionMode<T>(
  conversationId: string,
  actionType: string,
  write: (tx: Prisma.TransactionClient) => Promise<T>,
  session?: HostedActionSession,
  policyScope?: HostedPolicyScopeSource,
) {
  return prisma.$transaction(async (tx) => {
    await assertHostedActionModeInTransaction(tx, conversationId, actionType, session, policyScope);
    return write(tx);
  });
}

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

export async function createHostedAction(input: {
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
  /** Optional session for team-scoped server resolution. */
  session?: HostedActionSession | null;
}) {
  const { conversationId, messageId, tool, userId } = input;
  const session =
    input.session ??
    ({
      userId,
      roles: [] as RoleKey[],
      currentTeamId: null,
    } satisfies HostedActionSession);
  input.signal?.throwIfAborted();
  const missing = missingHostedPermission(session, tool.actionType);
  if (missing) throw markNonDisclosingError(new ForbiddenError(t("backend.ai.permissionDenied.required", { permission: missing })));
  // The tool as the model called it: two tools can share an action type (modify_config / patch_config), and each
  // is checked against its own parameters.
  const definition = HOSTED_TOOLS.find((entry) => entry.name === tool.name && !entry.internal) ??
    HOSTED_TOOLS.find((entry) => entry.actionType === tool.actionType)!;
  const properties = definition.parameters.properties as Record<string, { type: string; enum?: string[]; minimum?: number; maximum?: number }>;
  const required = (definition.parameters.required ?? []) as string[];
  // Many models fill every optional parameter they do not use with null ("serverQuery": null). An optional null
  // means "not given"; it used to refuse the whole call as invalid parameters.
  const callArgs: Record<string, unknown> = Object.fromEntries(
    Object.entries(input.args).filter(([key, value]) => value !== null || required.includes(key)),
  );
  if (required.some((key) => !Object.hasOwn(callArgs, key)) || Object.entries(callArgs).some(([key, value]) => {
    if (!Object.hasOwn(properties, key)) return true;
    const field = properties[key]!;
    const type = Array.isArray(value) ? "array" : typeof value;
    if (field.type === "integer") return typeof value !== "number" || !Number.isSafeInteger(value) || value < (field.minimum ?? -Infinity) || value > (field.maximum ?? Infinity);
    return value === null || type !== field.type || (field.enum && !field.enum.includes(String(value)));
  })) throw new HostedNonDisclosingError(t("backend.ai.invalidActionParameters"));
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
  const needsServer = !SERVERLESS_ACTION_TYPES.has(tool.actionType);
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
  const snapshot = resolvedServer && { id: resolvedServer.id, name: resolvedServer.name, host: resolvedServer.host };
  const teamId = automation
    ? automation.teamId
    : playbookProposal
      ? playbookProposal.teamId
      : resolvedServer
        ? resolvedServer.teamId
        : session.currentTeamId ?? null;
  let params: Record<string, unknown> = { ...args, ...(serverId ? { serverId, serverSnapshot: snapshot } : {}) };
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
  let effectiveRisk: CommandRiskLevel = tool.riskLevel;
  let riskReasons: string[] = [];
  let denylisted = false;
  if (playbookProposal) {
    effectiveRisk = maxRiskLevel(tool.riskLevel, playbookProposal.maxRisk);
    riskReasons = playbookProposal.riskReasons;
  } else if (automation && typeof automation.command === "string") {
    // The card's risk is what its command is (for the operating system it runs on), not a fixed "critical": a
    // read-only check on a schedule is not the same proposal as a destructive one. A schedule that will run
    // unattended is never below high, and a denylisted command is always critical.
    const assessment = classifyCommandRisk(automation.command, automation.operatingSystem);
    const unattended = automation.approvalMode === "approve_once" && automation.executionMode !== "now";
    effectiveRisk = maxRiskLevel(tool.riskLevel, assessment.level, unattended ? "high" : null, assessment.denylisted ? "critical" : null);
    riskReasons = assessment.reasons;
    denylisted = assessment.denylisted;
  }
  // A change that could never become a command request (parameters the command builder refuses, a config file
  // too long for one request) was only found out when the person confirmed it. Refused here, it is an answer the
  // model can correct, and nobody is asked to confirm something that cannot run.
  if (serverId && !tool.autoApproved && !SERVERLESS_ACTION_TYPES.has(tool.actionType)) {
    const payload = await buildAssistantCommandRequestPayload({ tool, args: params, userId, serverId, teamId: resolvedServer?.teamId ?? null });
    const parsed = createCommandSchema.safeParse(payload);
    if (!parsed.success) {
      throw new HostedNonDisclosingError(firstSchemaSentence(parsed.error) ?? t("backend.ai.invalidActionParameters"));
    }
    const assessment = classifyCommandRisk(
      parsed.data.command,
      typeof resolvedServer?.operatingSystem === "string" ? resolvedServer.operatingSystem : "LINUX",
    );
    effectiveRisk = configRiskFloor(tool.actionType, params, maxRiskLevel(tool.riskLevel, assessment.level));
    riskReasons = withProtectedReason(tool.actionType, params, assessment.reasons);
    denylisted = assessment.denylisted;
    // Freeze the endpoint of every ordered target, from the rows this proposal resolved: confirming re-reads them
    // under lock and refuses a repointed one.
    const fingerprints = multiTargets
      ? multiTargets.map((target) => target.endpointFingerprint)
      : resolvedServer ? [hostedEndpointFingerprint(resolvedServer as Partial<HostedEndpointRow> & { id: string })] : [];
    params = { ...params, [TARGET_ENDPOINTS_PARAM]: fingerprints };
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
          effectiveRisk = maxRiskLevel(effectiveRisk, "high");
          riskReasons = Array.from(new Set([...riskReasons, "high.resume_unattended_schedule"]));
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
        autoApproved: tool.autoApproved,
        status: tool.autoApproved ? "APPROVED" : "PENDING_APPROVAL",
        requesterId: userId,
        approvedAt: tool.autoApproved ? new Date() : null,
      },
    });
    if (!tool.autoApproved) {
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

// ── 执行安全操作（Agent 优先，SSH 回退） ───────────────────

/** Characters of a read tool's output the model and the transcript keep (start and end around a marker). */
const SAFE_ACTION_STDOUT_CHARS = 5_000;
const SAFE_ACTION_STDERR_CHARS = 2_000;
/** Characters of one `read_file` page (the remote program already stops at whole lines within a byte budget). */
const READ_FILE_MAX_CHARS = 16_000;

/**
 * What `read_file` answers: the page of the file, and exactly which part of it that is. `truncated` is true
 * whenever the content is not the whole file, so a model never mistakes a page for the file.
 */
export function readFileToolData(stdout: string | null | undefined): Record<string, unknown> {
  const { meta, content: raw } = parseReadFileOutput(stdout);
  if (meta?.binary === true) {
    return { content: "", binary: true, truncated: false, totalLines: null, returnedRange: null, sizeBytes: typeof meta.sizeBytes === "number" ? meta.sizeBytes : null };
  }
  const masked = maskSecretsOnly(raw) ?? "";
  const content = truncateHeadTail(masked, READ_FILE_MAX_CHARS);
  const contentCut = content !== masked;
  if (!meta) {
    // An answer without its header (it should not happen): say plainly that the extent is unknown.
    return { content, truncated: true, totalLines: null, returnedRange: null, extentUnknown: true };
  }
  const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
  const startLine = number(meta.startLine);
  const endLine = number(meta.endLine);
  const moreAfter = meta.moreAfter === true;
  return {
    content,
    totalLines: number(meta.totalLines),
    returnedRange: startLine !== null && endLine !== null ? { startLine, endLine } : null,
    returnedLines: number(meta.returnedLines) ?? 0,
    truncated: meta.truncated === true || contentCut,
    ...(moreAfter && endLine !== null ? { nextStartLine: endLine + 1 } : {}),
    ...(meta.moreBefore === true ? { moreBefore: true } : {}),
    ...(meta.lineCut === true || contentCut ? { contentCut: true } : {}),
    sizeBytes: number(meta.sizeBytes),
  };
}

export async function executeSafeAction(
  action: {
    actionType: string;
    serverId: string | null;
    teamId: string | null;
    params: Record<string, unknown>;
  },
  context?: HostedActionExecutionContext,
): Promise<{ success: boolean; data: unknown; error?: string }> {
  const locale = context?.locale ?? "zh";
  if (context && !sessionHasPermission(context.session, context.requiredPermission ?? requiredPermissionForAction(action.actionType))) {
    return { success: false, data: null, error: permissionDeniedMessage(action.actionType, context.locale) };
  }

  context?.signal?.throwIfAborted();
  if (SERVERLESS_ACTION_TYPES.has(action.actionType)) {
    await context?.revalidate?.();
    context?.signal?.throwIfAborted();
  }
  const serverlessResult = await executeServerlessQuery(
    { actionType: action.actionType, params: action.params },
    sessionForTeamScope(context?.session),
    context?.locale,
    context?.knowledgeBudget,
  );
  if (serverlessResult) return serverlessResult;

  if (action.actionType === "run_playbook") {
    // Dangerous: never auto-execute. Confirm path queues a Playbook run after user approval.
    return {
      success: false,
      data: null,
      error: t( "backend.ai.runPlaybookRequiresConfirmation", locale),
    };
  }

  if (!action.serverId || action.teamId === undefined) {
    return { success: false, data: null, error: t( "backend.ai.noServerSpecified", locale), };
  }

  // Team-scoped server load (IDOR: never SSH into out-of-team hosts).
  const scope = sessionForTeamScope(context?.session);
  const access = scope ? serverTeamWhere(scope, "connect") : { teamId: null };
  const server = await prisma.server.findFirst({
    where: { id: action.serverId, enabled: true, teamId: action.teamId, AND: [access] },
    include: { sshKey: true },
  });

  if (!server) {
    return { success: false, data: null, error: t( "backend.ai.serverNotFound", locale), };
  }

  try {
    if (!isHostedActionType(action.actionType)) {
      return { success: false, data: null, error: t("backend.ai.unsupportedActionType", locale) };
    }
    // Windows (Agent-only): refuse Linux-only tools before building or dispatching anything.
    if (server.operatingSystem === "WINDOWS" && !windowsSupportsAction(action.actionType)) {
      return { success: false, data: null, error: windowsToolUnsupportedMessage(action.actionType, locale) };
    }
    const dialect = server.osDialect ? deserializeDialect(server.osDialect) : undefined;
    const command = buildCommand(action.actionType, action.params, dialect, server.operatingSystem);
    if (!command) {
      const error = server.operatingSystem === "WINDOWS"
        ? windowsToolUnsupportedMessage(action.actionType, locale)
        : t("backend.ai.unsupportedActionType", locale);
      return { success: false, data: null, error };
    }

    // Agent first; Linux may fall back to SSH, Windows never does (hard stop in the transport).
    const run = await runHostedServerCommand({
      server, command, teamId: action.teamId, access,
      timeoutMs: 60_000, signal: context?.signal, revalidate: context?.revalidate, locale,
    });
    if (!run.ok) return { success: false, data: null, error: run.error };
    const { result, transport } = run;
    const code = result.exitCode ?? 255;
    // Redact before cutting: the key that identifies a secret may otherwise be just outside the excerpt saved and
    // sent to the model. A long output keeps its start and its end around an explicit marker (never a silent tail).
    const stderr = truncateHeadTail(maskSecretsOnly(result.stderr) ?? "", SAFE_ACTION_STDERR_CHARS);
    if (action.actionType === "read_file" && code === 0) {
      return { success: true, data: { ...readFileToolData(result.stdout), stderr, exitCode: code, transport } };
    }
    return {
      success: code === 0,
      data: {
        stdout: truncateHeadTail(maskSecretsOnly(result.stdout) ?? "", SAFE_ACTION_STDOUT_CHARS),
        stderr,
        exitCode: code,
        transport,
      },
      error: code !== 0
        ? t("backend.ai.commandExecutionFailed", locale, { code })
        : undefined,
    };
  } catch (err) {
    context?.signal?.throwIfAborted();
    if (err instanceof ForbiddenError) throw err;
    return {
      success: false,
      data: null,
      error: t("backend.ai.executionFailed", locale, {
        error: err instanceof Error
          ? err.message
          : t("backend.ai.unknownError", locale),
      }),
    };
  }
}


// ── 审批操作 ──────────────────────────────────────────────

/**
 * The tool wrapper approveHostedAction / confirmHostedAction both hand to
 * buildAssistantCommandRequestPayload (TR: duplicated verbatim in both tails).
 * Every field except name/description/parameters comes straight off the action
 * row so the assistant-issued metadata survives the approval hop.
 */
function hostedActionTool(action: {
  actionType: string;
  actionName: string;
  riskLevel: string;
  autoApproved: boolean;
}): HostedTool {
  return {
    name: action.actionType,
    description: "",
    parameters: {},
    riskLevel: action.riskLevel as HostedTool["riskLevel"],
    autoApproved: action.autoApproved,
    // Both call sites have passed isHostedActionType() before reaching here.
    actionType: action.actionType as HostedTool["actionType"],
    actionName: action.actionName,
  };
}

type HostedActionRef = { id: string; conversationId: string; toolCallId: string | null };
type HostedArtifact = {
  status: "APPROVED" | "EXECUTING" | "COMPLETED";
  result: Record<string, unknown>;
  toolResult: Record<string, unknown>;
  commandRequestId?: string;
  /** True only for actions that have truly finished (cron, playbook queued, scheduled task created); false while a CommandRequest awaits review or runs. */
  terminal: boolean;
};

function commandArtifact(command: { id: string; requiresApproval: boolean }): HostedArtifact {
  if (command.requiresApproval) {
    const result = { commandRequestId: command.id, requiresApproval: true, executed: false };
    return {
      status: "APPROVED",
      result,
      toolResult: {
        success: false,
        executed: false,
        retryable: false,
        status: "AWAITING_REVIEW",
        commandRequestId: command.id,
        requiresApproval: true,
      },
      commandRequestId: command.id,
      terminal: false,
    };
  }
  const result = { commandRequestId: command.id, requiresApproval: false, executed: true };
  return {
    status: "EXECUTING",
    result,
    toolResult: {
      success: false,
      executed: true,
      pending: true,
      retryable: false,
      status: "EXECUTING",
      commandRequestId: command.id,
      requiresApproval: false,
    },
    commandRequestId: command.id,
    terminal: false,
  };
}

function automationArtifact(result: Record<string, unknown>): HostedArtifact {
  const commandRequestId = typeof result.commandRequestId === "string" ? result.commandRequestId : undefined;
  if (result.kind === "command_request" && commandRequestId) {
    const pendingCommand = result.requiresApproval === true;
    return {
      status: pendingCommand ? "APPROVED" : "EXECUTING",
      result,
      toolResult: pendingCommand
        ? { success: false, executed: false, retryable: false, status: "AWAITING_REVIEW", data: result }
        : { success: false, executed: true, pending: true, retryable: false, status: "EXECUTING", data: result },
      commandRequestId,
      terminal: false,
    };
  }
  return {
    status: "COMPLETED",
    result,
    toolResult: { success: true, status: "COMPLETED", data: result },
    commandRequestId,
    terminal: true,
  };
}

function playbookArtifact(playbookId: string, playbookName: string | undefined, run: { id: string; status: string }): HostedArtifact {
  return {
    status: "COMPLETED",
    result: { playbookId, playbookName, runId: run.id, status: run.status },
    toolResult: { success: true, status: "COMPLETED", playbookId, runId: run.id, runStatus: run.status },
    terminal: true,
  };
}

function hostedArtifactUpdate(artifact: HostedArtifact, now: Date) {
  return {
    status: artifact.status,
    result: JSON.stringify(artifact.result),
    errorMessage: null,
    ...(artifact.commandRequestId ? { commandRequestId: artifact.commandRequestId } : {}),
    ...(artifact.status === "EXECUTING" ? { executedAt: now } : {}),
    completedAt: artifact.terminal ? now : null,
  };
}

async function persistHostedArtifact(action: HostedActionRef, artifact: HostedArtifact) {
  const now = new Date();
  if (!artifact.terminal) {
    // Non-terminal handoff (CommandRequest awaiting review or executing inline):
    // perform the conditional non-terminal update AND placeholder tool reply in ONE
    // transaction using the same parent-then-action lock order as `projectCommandOutcomeToHostedAction`
    // so a late placeholder can never overwrite a committed terminal outcome.
    await withHostedToolWrite(action.id, async (tx) => {
      const claimed = await tx.aiHostedAction.updateMany({
        where: { id: action.id, status: { in: ["PENDING_APPROVAL", "APPROVED", "EXECUTING"] } },
        data: hostedArtifactUpdate(artifact, now),
      });
      if (claimed.count > 0 && action.toolCallId) {
        await persistHostedToolOutcome(action, artifact.toolResult, tx);
      }
    });
    if (artifact.commandRequestId) {
      await projectCommandOutcomeToHostedAction(artifact.commandRequestId);
    }
    return;
  }
  await recordHostedOutcome(action, hostedArtifactUpdate(artifact, now), artifact.toolResult);
}

// A legacy reply may need inserting. Acquire its parent's FK lock before locking the action,
// in the same order as a clear or cascading conversation deletion.
function withHostedToolWrite<T>(actionId: string, write: (tx: Prisma.TransactionClient) => Promise<T>) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT c.id FROM ai_conversations c JOIN ai_hosted_actions a ON a."conversationId" = c.id
      WHERE a.id = ${actionId} FOR SHARE OF c`;
    return write(tx);
  });
}

async function recordHostedOutcome(
  action: HostedActionRef,
  data: Prisma.AiHostedActionUncheckedUpdateInput,
  outcome: Record<string, unknown>,
) {
  const completedAt = new Date();
  await prisma.aiHostedAction.update({ where: { id: action.id }, data: { ...data, completedAt: action.toolCallId ? null : completedAt } });
  if (!action.toolCallId) return;
  // A committed result with no completion timestamp is a durable request for the maintenance sweep.
  try {
    await withHostedToolWrite(action.id, async (tx) => {
      const pending = await tx.aiHostedAction.updateMany({ where: { id: action.id, completedAt: null }, data: { completedAt } });
      if (pending.count) await persistHostedToolOutcome(action, outcome, tx);
    });
  } catch {
    // Recovery retries just this projection. Never re-run the external operation.
  }
}


async function persistHostedToolOutcome(
  action: HostedActionRef,
  outcome: Record<string, unknown>,
  db: Prisma.TransactionClient,
) {
  if (!action.toolCallId) return;
  const content = JSON.stringify({ actionId: action.id, ...outcome });
  const where = { conversationId: action.conversationId, role: "tool", toolCallId: action.toolCallId };
  const updated = await db.aiMessage.updateMany({ where: { ...where, id: action.id }, data: { content } });
  if (updated.count) return;
  // Keep the original position of pre-upgrade approval messages. Several placeholders can
  // share a provider call ID, so only the server-written actionId identifies a legacy reply.
  const legacy = await db.aiMessage.findMany({
    where, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true, content: true, createdAt: true },
  });
  const linked = legacy.filter((message) => storedRecord(message.content).actionId === action.id);
  await db.aiMessage.upsert({
    where: { id: action.id }, update: { content },
    create: { ...where, id: action.id, content, createdAt: linked[0]?.createdAt },
  });
  if (linked.length) await db.aiMessage.deleteMany({ where: { ...where, id: { in: linked.map((message) => message.id) } } });
}

async function persistHostedActionFailure(
  action: HostedActionRef,
  error: unknown,
) {
  const message = error instanceof Error ? error.message : t("backend.ai.unknownError");
  await recordHostedOutcome(action, { status: "FAILED", errorMessage: message }, { success: false, status: "FAILED", error: message });
}

type ClaimedAction = HostedActionRef & { actionType: string; params: string; teamId: string | null };

function storedRecord(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // A damaged params string must not block reconciliation of this batch.
  }
  return {};
}

function isScheduledProposal(params: Record<string, unknown>) {
  return params.executionMode === "once" || params.executionMode === "daily";
}

function createsHostedArtifact(actionType: string) {
  if (actionType === "create_automation_task" || actionType === "run_playbook") return true;
  return !SERVERLESS_ACTION_TYPES.has(actionType) && HOSTED_TOOLS.some((tool) => tool.actionType === actionType && !tool.autoApproved);
}

async function findHostedArtifact(action: ClaimedAction, params: Record<string, unknown>): Promise<HostedArtifact | null> {
  if (!createsHostedArtifact(action.actionType)) return null;
  if (action.actionType === "run_playbook") {
    const run = await prisma.playbookRun.findFirst({
      where: { AND: [
        { triggerContext: { path: ["source"], equals: "ai_hosted_action" } },
        { triggerContext: { path: ["hostedActionId"], equals: action.id } },
      ] },
      select: { id: true, playbookId: true, status: true },
    });
    return run ? playbookArtifact(run.playbookId, typeof params.playbookName === "string" ? params.playbookName : undefined, run) : null;
  }

  const automation = action.actionType === "create_automation_task";
  if (automation && params.executionMode !== "now") {
    const task = await prisma.scheduledTask.findUnique({
      where: { id: scheduledAutomationTaskId(action.id) },
      select: { id: true, scheduleType: true },
    });
    if (task) return automationArtifact({ kind: "scheduled_task", scheduledTaskId: task.id, scheduleType: task.scheduleType });
    if (isScheduledProposal(params)) return null;
  }
  const command = await prisma.commandRequest.findUnique({
    where: {
      idempotencyKey: automation ? `ai-automation:${action.id}` : `ai-hosted-action:${action.id}`,
      // Before proposal cards were team-stamped, their target team was already
      // serialized in the materialized params.
      teamId: automation && (typeof params.teamId === "string" || params.teamId === null) ? params.teamId : action.teamId,
      initiatedByType: "ASSISTANT",
    },
    select: { id: true, status: true },
  });
  if (!command) return null;
  const requiresApproval = command.status === "PENDING_APPROVAL";
  return automation
    ? automationArtifact({ kind: "command_request", commandRequestId: command.id, requiresApproval })
    : commandArtifact({ id: command.id, requiresApproval });
}

// The creator may have committed before losing its reply. If this lookup also
// fails, leave the claim open so the maintenance worker can try again.
async function recordArtifactCreationError(action: ClaimedAction, error: unknown) {
  const artifact = await findHostedArtifact(action, storedRecord(action.params));
  if (artifact) return persistHostedArtifact(action, artifact);
  await persistHostedActionFailure(action, error);
}

const INTERRUPTED_ACTION_AFTER_MS = 30 * 60_000;
const ARTIFACT_PENDING_RECHECK = JSON.stringify({ verified: false, pendingRecheck: true });

async function* interruptedHostedActions(now: Date) {
  const cutoff = new Date(now.getTime() - INTERRUPTED_ACTION_AFTER_MS);
  let after: { createdAt: Date; id: string } | undefined;
  // Stable keyset, independent of mutable status/completedAt. Limit the sweep to rows present at its start.
  const page = (cursor?: { createdAt: Date; id: string }) => prisma.aiHostedAction.findMany({
    where: {
      createdAt: { lte: now },
      ...(cursor && { AND: [{ OR: [{ createdAt: { gt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { gt: cursor.id } }] }] }),
      OR: [
        { completedAt: null, OR: [
          // REJECTED: rows rejected before the rejection settled its own completion time (repair them).
          { status: { in: ["FAILED", "COMPLETED", "REJECTED"] } },
          { status: "EXECUTING", executedAt: { lt: cutoff } },
          { status: "APPROVED", approvedAt: { lt: cutoff } },
          { status: "EXECUTING", executedAt: null, createdAt: { lt: cutoff } },
          { status: "APPROVED", approvedAt: null, createdAt: { lt: cutoff } },
        ] },
        { status: "APPROVED", result: ARTIFACT_PENDING_RECHECK, completedAt: { lt: cutoff } },
      ],
    },
    select: { id: true, createdAt: true, teamId: true, conversationId: true, toolCallId: true, actionType: true, params: true, result: true, errorMessage: true, status: true, commandRequestId: true, approvedAt: true, executedAt: true, completedAt: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 50,
  });
  for (;;) {
    const batch = await page(after);
    yield* batch;
    if (batch.length < 50) return;
    after = batch[batch.length - 1]!;
  }
}

export async function recoverInterruptedHostedActions(now = new Date()) {
  let recovered = 0;
  for await (const action of interruptedHostedActions(now)) {
    const receipt = storedRecord(action.result);
    const linkedCommandId =
      action.commandRequestId ??
      (action.status === "EXECUTING" && typeof receipt.commandRequestId === "string"
        ? receipt.commandRequestId
        : null);
    if (linkedCommandId && (action.status === "APPROVED" || action.status === "EXECUTING")) {
      const cmd = await prisma.commandRequest.findUnique({
        where: { id: linkedCommandId },
        select: { id: true, status: true },
      });
      if (cmd && ["PENDING_APPROVAL", "APPROVED", "RUNNING", "CANCELLING"].includes(cmd.status)) {
        // Linked CommandRequest is still alive — never overwrite it with a premature interrupted/approved state.
        continue;
      }
      if (cmd && await projectCommandOutcomeToHostedAction(cmd.id)) {
        recovered += 1;
        continue;
      }
    }
    if (!action.completedAt && (action.status === "COMPLETED" || action.status === "FAILED" || action.status === "REJECTED")) {
      const result = storedRecord(action.result);
      const outcome = action.status === "FAILED" || action.status === "REJECTED"
        ? { success: false, status: action.status, error: action.errorMessage }
        : action.actionType === "run_playbook" ? { success: true, status: "COMPLETED", playbookId: result.playbookId, runId: result.runId, runStatus: result.status }
        : { success: true, status: "COMPLETED", data: result };
      const synced = await withHostedToolWrite(action.id, async (tx) => {
        const claimed = await tx.aiHostedAction.updateMany({ where: { id: action.id, status: action.status, result: action.result, completedAt: null }, data: { completedAt: now } });
        if (claimed.count) await persistHostedToolOutcome(action, outcome, tx);
        return claimed.count;
      });
      recovered += synced;
      continue;
    }
    const params = storedRecord(action.params);
    // Earlier releases wrote the command pointer and its tool reply separately.
    // The original receipt remains evidence even if the command has since been deleted.
    const artifact = action.status === "APPROVED" && typeof receipt.commandRequestId === "string" && typeof receipt.requiresApproval === "boolean"
      ? commandArtifact({ id: receipt.commandRequestId, requiresApproval: receipt.requiresApproval })
      : await findHostedArtifact(action, params);
    const error = t("backend.ai.actionInterrupted");
    // A slow writer can still commit after our lookup; legacy timers may have
    // no correlation key. Retain the approval and retry the lookup on a later
    // sweep, after fresh claims. If still absent, leave it for manual review.
    const unverified = createsHostedArtifact(action.actionType) || action.actionType === "manage_cron";
    const rechecked = action.result === ARTIFACT_PENDING_RECHECK;
    const status = unverified ? "APPROVED" as const : "FAILED" as const;
    const data = artifact
      ? hostedArtifactUpdate(artifact, now)
      : {
        status, errorMessage: error, completedAt: now,
        ...(unverified && { result: rechecked ? JSON.stringify({ verified: false }) : ARTIFACT_PENDING_RECHECK }),
      };
    const settled = await withHostedToolWrite(action.id, async (tx) => {
      const claimed = await tx.aiHostedAction.updateMany({
        where: { id: action.id, status: action.status, approvedAt: action.approvedAt, executedAt: action.executedAt, result: action.result, completedAt: action.completedAt },
        data,
      });
      if (claimed.count === 0) return false;
      if (!artifact && rechecked) return false;
      await persistHostedToolOutcome(action, artifact
        ? artifact.toolResult
        : { success: false, status, error }, tx);
      return true;
    });
    if (settled) recovered += 1;
  }
  return { recovered };
}

function claimPendingHostedAction(
  action: { id: string; conversationId: string; actionType: string; serverId?: string | null; targetServerIds?: string[] | null; params?: string },
  actor: HostedActionSession,
  actionScope: Record<string, unknown>,
  status: "APPROVED" | "EXECUTING",
  extraData?: Prisma.AiHostedActionUncheckedUpdateManyInput,
) {
  const missing = missingHostedPermission(actor, action.actionType);
  if (missing) throw new ForbiddenError(t("backend.ai.permissionDenied.required", { permission: missing }));
  // Server-bound actions are gated by their targets' layered ceiling, and so is a playbook by every one of its
  // command targets (and again under the playbook lock when its run is queued). Automations resolve their
  // targets' policy where they create their command requests and tasks.
  const policyScope: HostedPolicyScope = action.actionType === "run_playbook"
    ? { serverIds: hostedActionTargetIds({ serverId: null, targetServerIds: action.targetServerIds, params: action.params ?? null }) }
    : SERVERLESS_ACTION_TYPES.has(action.actionType)
      ? {}
      : { serverIds: hostedActionTargetIds({ serverId: action.serverId ?? null, targetServerIds: action.targetServerIds, params: action.params ?? null }) };
  return withHostedActionMode(action.conversationId, action.actionType, (tx) => tx.aiHostedAction.updateMany({
    where: { id: action.id, status: "PENDING_APPROVAL", ...actionScope },
    data: {
      status,
      approverId: actor.userId,
      approvedAt: new Date(),
      ...(status === "EXECUTING" && { executedAt: new Date() }),
      ...extraData,
    },
  }), actor, policyScope);
}

function commandDigest(command: string) {
  return {
    commandSha256: createHash("sha256").update(command).digest("hex"),
    commandLength: command.length,
  };
}

export type ConfirmHostedActionOptions = {
  editedCommand?: string;
  acknowledgeCritical?: boolean;
};

export type HostedCommandDecisionResult = {
  executedInline: boolean;
  commandRequestId: string | null;
  requiresApproval: boolean;
  status: string;
};


/**
 * Execute an AI-initiated mutating server action automatically during AUTO /
 * FULL_AUTO streaming, through a durable APPROVED CommandRequest with mode
 * re-verification under FOR SHARE and audit logging.
 */
export async function executeAutoHostedCommandAction(input: {
  action: {
    id: string;
    conversationId: string;
    toolCallId: string | null;
    actionType: string;
    actionName: string;
    riskLevel: string;
    autoApproved: boolean;
    serverId: string | null;
    targetServerIds?: string[] | null;
    teamId: string | null;
    params: string;
  };
  session: HostedActionSession;
  streamStartMode: AiAutomationMode;
  streamStartPinnedServerIds?: readonly string[];
  mutatingStepsThisTurn?: number;
  /** The real user message of the turn: its automatic-mutation budget is reserved durably under its row lock. */
  userMessageId?: string;
  decisionSource: "AI_MODE_AUTO" | "AI_MODE_FULL_AUTO";
  effectiveRisk: CommandRiskLevel;
  riskReasons: string[];
  denylisted?: boolean;
}): Promise<{ commandRequestId: string; requiresApproval: boolean; status: string }> {
  const { action, session } = input;
  if (!action.serverId) throw new BusinessError(t("backend.ai.noTargetVpsBoundCannotCreateCommandRequest"));
  const params = storedRecord(action.params);
  const targetIds = hostedActionTargetIds({ serverId: action.serverId, targetServerIds: action.targetServerIds, params });
  const commandRequestPayload = await buildAssistantCommandRequestPayload({
    tool: hostedActionTool(action),
    args: params,
    userId: session.userId,
    serverId: action.serverId,
    teamId: action.teamId ?? session.currentTeamId ?? null,
  });

  const actionScope = session.currentTeamId
    ? { teamId: session.currentTeamId }
    : teamWhere(sessionForTeamScope(session)!);
  const claimed = await claimPendingHostedAction(action, session, actionScope, "EXECUTING", {
    effectiveRisk: input.effectiveRisk,
    riskReasons: input.riskReasons,
    decisionSource: input.decisionSource,
    modeAtDecision: input.streamStartMode,
  });
  if (claimed.count === 0) {
    throw new BusinessError(t("backend.ai.actionIsNotPendingConfirmationMayHaveJust"));
  }

  const viaToken = Boolean(verifiedBearerTokenId(session));
  const streamPins = Array.isArray(input.streamStartPinnedServerIds)
    ? input.streamStartPinnedServerIds.filter(Boolean)
    : [];
  let request: Awaited<ReturnType<typeof createCommandRequest>>;
  try {
    request = await createCommandRequest(
      { ...commandRequestPayload, approvalRequired: false, idempotencyKey: `ai-hosted-action:${action.id}` },
      { ...session, currentTeamId: session.currentTeamId ?? null },
      undefined,
      async (tx, commandRequestId) => {
        const [conv] = await tx.$queryRaw<
          Array<{
            hostingEnabled: boolean;
            automationMode: AiAutomationMode;
            automationModeExpiresAt?: Date | null;
            pinnedServerIds?: string[] | null;
          }>
        >`SELECT "hostingEnabled", "automationMode", "automationModeExpiresAt", "pinnedServerIds" FROM ai_conversations WHERE id = ${action.conversationId} FOR SHARE`;
        if (!conv?.hostingEnabled) throw new BusinessError(t("backend.ai.hostingDisabled"));
        // The turn's automatic-mutation budget, reserved durably: the user message row lock serializes reservations
        // of one turn (conversation, then message: the order every generation write takes), and the count includes
        // claims made by earlier streams of the same turn (a /continue never resets it).
        let mutatingStepsThisTurn = input.mutatingStepsThisTurn ?? 0;
        if (input.userMessageId) {
          await tx.$queryRaw`SELECT id FROM ai_messages WHERE id = ${input.userMessageId} AND "conversationId" = ${action.conversationId} FOR UPDATE`;
          mutatingStepsThisTurn = Math.max(
            mutatingStepsThisTurn,
            await countTurnAutomaticMutations(tx, action.conversationId, input.userMessageId, action.id),
          );
        }
        // Live layered policy of every target (customer / tag / customer+tag overrides, strictest wins).
        const scoped = await resolveHostedPolicies({ serverIds: targetIds, fresh: true });
        const livePolicies = scoped.policies;
        const resolved = resolveEffectiveAutomationMode({
          requestedMode: conv.automationMode,
          expiresAt: conv.automationModeExpiresAt ?? null,
          policies: scoped.platform,
          targetPolicies: livePolicies,
          session,
          viaToken,
          streamStartMode: input.streamStartMode,
        });
        const requiredMode: AiAutomationMode = input.decisionSource === "AI_MODE_FULL_AUTO" ? "FULL_AUTO" : "AUTO";
        if (MODE_RANK[resolved.effectiveMode] < MODE_RANK[requiredMode]) {
          throw new BusinessError(t("backend.ai.hostedAuthorizationChanged"));
        }
        // Narrowing pins mid-turn removes unpinned servers; clearing/broadening pins never expands stream-start authority.
        const livePins = Array.isArray(conv.pinnedServerIds) ? conv.pinnedServerIds.filter(Boolean) : [];
        let effectivePinnedServerIds: string[];
        if (streamPins.length > 0 && livePins.length > 0) {
          const narrowed = streamPins.filter((id) => livePins.includes(id));
          effectivePinnedServerIds = narrowed.length > 0 ? narrowed : ["__disjoint_pins__"];
        } else if (streamPins.length > 0) {
          effectivePinnedServerIds = streamPins;
        } else {
          effectivePinnedServerIds = livePins;
        }
        const toolEntry = HOSTED_TOOLS.find((entry) => entry.actionType === action.actionType);
        if (!toolEntry) {
          throw new BusinessError(t("backend.ai.unsupportedActionType"));
        }
        const recheck = decideAiAutoExecution({
          effectiveMode: resolved.effectiveMode,
          actionType: toolEntry.actionType,
          effectiveRisk: input.effectiveRisk,
          denylisted: Boolean(input.denylisted),
          policies: livePolicies,
          submitterMayExecute: sessionHasPermission(session, "command:execute"),
          targetServerId: action.serverId,
          targetServerIds: targetIds,
          // The same rollout the stream decided with (the staged default when the model left the flags out).
          ...(Array.isArray(params.serverIds) || targetIds.length > 1 ? { rollout: normalizeHostedRollout(params, targetIds.length) } : {}),
          requiresExplicitAck: requiresConfigExplicitAck(action.actionType, params),
          pinnedServerIds: effectivePinnedServerIds,
          hasSelectedCustomer: Boolean(session.currentTeamId),
          mutatingStepsThisTurn,
        });
        if (!recheck.autoRun) {
          throw new BusinessError(t("backend.ai.hostedAuthorizationChanged"));
        }
        // The targets must still be the endpoints that were reviewed (locked until this request commits).
        await assertFrozenHostedEndpoints(tx, action.serverId, params);
        await tx.aiHostedAction.updateMany({
          where: { id: action.id },
          data: { commandRequestId, modeAtDecision: resolved.effectiveMode },
        });
      },
      { origin: "AI_CHAT", decisionSource: input.decisionSource, recordEndpointReceipts: true },
    );
  } catch (error) {
    await recordArtifactCreationError(action, error);
    throw error;
  }

  await auditUserAction(
    session.userId,
    request.requiresApproval ? "ai.hosted-action.submit" : "ai.hosted-action.auto_execute",
    {
      actionId: action.id,
      commandRequestId: request.id,
      actionType: action.actionType,
      effectiveRisk: input.effectiveRisk,
      decisionSource: input.decisionSource,
      modeAtDecision: input.streamStartMode,
      requiresApproval: request.requiresApproval,
      ...commandDigest(commandRequestPayload.command),
    },
    undefined,
    action.teamId ?? session.currentTeamId ?? null,
  );
  await persistHostedArtifact(action, commandArtifact(request));
  return { commandRequestId: request.id, requiresApproval: request.requiresApproval, status: request.status };
}

async function executeConfirmedCronAction(action: ClaimedAction, actor: HostedActionSession, actionScope: Record<string, unknown>) {
  const missing = missingHostedPermission(actor, action.actionType);
  if (missing) throw new ForbiddenError(permissionDeniedMessage(action.actionType));
  const params = storedRecord(action.params);
  // Resuming turns runs back on: the strictest ceiling of every target of the task, read under the task's row
  // lock (the transition below takes the same lock), must still offer the tool.
  const policyScope = params.action === "resume" && typeof params.taskId === "string"
    ? async (tx: Prisma.TransactionClient): Promise<HostedPolicyScope> => {
        const rows = await tx.$queryRaw<Array<{ serverIds: string[] | null }>>`SELECT "serverIds" FROM scheduled_tasks
          WHERE id = ${String(params.taskId).trim()} AND "teamId" IS NOT DISTINCT FROM ${action.teamId}::text FOR UPDATE`;
        const serverIds = Array.isArray(rows?.[0]?.serverIds) ? rows[0]!.serverIds!.filter(Boolean) : [];
        return { serverIds };
      }
    : undefined;
  await withHostedActionMode(action.conversationId, action.actionType, async (tx) => {
    const now = new Date();
    const claim = await tx.aiHostedAction.updateMany({
      where: { id: action.id, status: "PENDING_APPROVAL", ...actionScope },
      data: { status: "EXECUTING", approverId: actor.userId, approvedAt: now, executedAt: now },
    });
    if (!claim.count) throw new BusinessError(t("backend.ai.actionIsNotPendingConfirmationMayHaveJust"));
    const data = await applyHostedCronChange(tx, action.teamId, params, actor);
    await tx.aiHostedAction.update({ where: { id: action.id }, data: {
      status: "COMPLETED", completedAt: now, errorMessage: null, result: JSON.stringify(data),
    } });
    await persistHostedToolOutcome(action, { success: true, status: "COMPLETED", data }, tx);
  }, actor, policyScope);
}

async function executeConfirmedAutomationAction(
  action: ClaimedAction,
  actor: HostedActionSession,
  actionScope: Record<string, unknown>,
) {
  const claimed = await claimPendingHostedAction(action, actor, actionScope, "EXECUTING");
  if (claimed.count === 0) {
    throw new BusinessError(t("backend.ai.actionIsNotPendingConfirmationMayHaveJust"));
  }

  let result: Awaited<ReturnType<typeof executeAutomationProposal>>;
  try {
    result = await executeAutomationProposal(
      JSON.parse(action.params) as Record<string, unknown>,
      actor,
      action.id,
      action.teamId,
    );
  } catch (error) {
    return recordArtifactCreationError(action, error);
  }
  await persistHostedArtifact(action, automationArtifact(result));
}

export async function approveHostedAction(
  actionId: string,
  approver: HostedActionSession,
  options?: { acknowledgeCritical?: boolean },
) {
  if (!sessionHasPermission(approver, "ai:action:approve")) throw new ForbiddenError(t("backend.ai.missingPermissionAiActionApprove"));

  // An approver acts inside the selected customer. Platform administrators with
  // no selected customer retain the explicit global recovery path for legacy rows.
  const approvalScope = approver.currentTeamId
    ? { teamId: approver.currentTeamId }
    : teamWhere(sessionForTeamScope(approver)!);
  const actionScope = approvalScope;
  const action = await prisma.aiHostedAction.findFirst({
    where: { id: actionId, ...actionScope },
  });
  if (!action) throw new NotFoundError(t("backend.ai.actionNotFoundOrNotAuthorizedToApprove"));
  if (action.status !== "PENDING_APPROVAL") throw new BusinessError(t("backend.ai.actionIsNotPendingApproval"));
  if (!isHostedActionType(action.actionType)) throw new BusinessError(t("backend.ai.unsupportedActionType"));
  if (SERVERLESS_ACTION_TYPES.has(action.actionType) && action.actionType !== "create_automation_task" && action.actionType !== "manage_cron" && action.actionType !== "run_playbook") {
    throw new BusinessError(t("backend.ai.listQueryToolsDoNotRequireCreatingA"));
  }
  if (!sessionHasPermission(approver, "command:approve")) {
    throw new ForbiddenError(t("backend.ai.permissionDenied.required", { permission: "command:approve" }));
  }
  // SoD (self-review) is a platform rule no override changes; resolved for this action's targets all the same.
  const { policies } = await resolveHostedPolicies({ serverIds: hostedActionTargetIds(action), fresh: true });
  if (!mayReviewCommandRequest(approver, action.requesterId, null, false, policies.commandSelfReview)) {
    throw new BusinessError(t("backend.command.cannotSelfReview"));
  }
  // The same mandatory critical acknowledgement as a confirmation, on every branch, after the branch's own
  // authorization and before any claim or dispatch: a protected config file, or a card whose reviewed risk is
  // critical (automations, schedules and playbooks included), never runs on an approval that did not acknowledge it.
  const acknowledged = options?.acknowledgeCritical === true;
  const requireCriticalAck = () => {
    if (!acknowledged && (isProtectedConfigAction(action.actionType, storedRecord(action.params)) || action.effectiveRisk === "critical")) {
      throw new BusinessError(t("backend.ai.criticalAckRequired"));
    }
  };
  if (action.actionType === "create_automation_task") {
    if (approver.userId !== action.requesterId) {
      throw new ForbiddenError(t("backend.ai.actionNotFoundOrNotAuthorizedToApprove"));
    }
    requireCriticalAck();
    await executeConfirmedAutomationAction(action, approver, actionScope);
    return;
  }
  if (action.actionType === "manage_cron") {
    requireCriticalAck();
    await executeConfirmedCronAction(action, approver, actionScope);
    return;
  }
  if (action.actionType === "run_playbook") {
    if (approver.userId !== action.requesterId) {
      throw new ForbiddenError(t("backend.ai.actionNotFoundOrNotAuthorizedToApprove"));
    }
    requireCriticalAck();
    await runPlaybookHostedAction(action, approver, actionScope, JSON.parse(action.params) as Record<string, unknown>);
    return;
  }
  const missing = missingHostedPermission(approver, action.actionType);
  if (missing) throw new ForbiddenError(t("backend.ai.permissionDenied.required", { permission: missing }));
  if (!action.serverId) throw new BusinessError(t("backend.ai.noTargetVpsBoundCannotCreateCommandRequest"));
  requireCriticalAck();

  const params = JSON.parse(action.params) as Record<string, unknown>;
  const commandRequestPayload = await buildAssistantCommandRequestPayload({
    tool: hostedActionTool(action),
    args: params,
    userId: action.requesterId,
    serverId: action.serverId,
    teamId: action.teamId ?? approver.currentTeamId ?? null,
  });
  // The command as it would run now: a denylisted or critical command needs the acknowledgement too, whatever
  // the card recorded when it was proposed (unknown target systems are classified as Linux).
  let approvalTargets: Array<{ operatingSystem: string | null }> = [];
  try {
    const rows = await prisma.server.findMany({
      where: { id: { in: commandRequestPayload.serverIds }, teamId: action.teamId ?? approver.currentTeamId ?? null },
      select: { operatingSystem: true },
    });
    approvalTargets = Array.isArray(rows) ? rows : [];
  } catch {
    approvalTargets = [];
  }
  const approvalAssessment = classifyCommandRiskForTargets(
    commandRequestPayload.command,
    approvalTargets.map((server) => server.operatingSystem),
  );
  if (!acknowledged && (approvalAssessment.denylisted || approvalAssessment.level === "critical")) {
    throw new BusinessError(t("backend.ai.criticalAckRequired"));
  }

  const reviewDecisionSource: CommandDecisionSource =
    approver.userId === action.requesterId ? "SELF_REVIEW" : "REVIEWER";

  // Atomic compare-and-swap first, as confirmHostedAction does: creating the
  // command before it let a rejection that won the swap leave a command
  // request behind that still ran.
  const claimed = await claimPendingHostedAction(action, approver, actionScope, "EXECUTING", {
    decisionSource: reviewDecisionSource,
  });
  if (claimed.count === 0) {
    throw new BusinessError(t("backend.ai.actionIsNotPendingApproval"));
  }

  // Stable idempotency bridges retries/races to one durable CommandRequest.
  // Cross-user approval records CommandApproval + endpoint receipts atomically
  // so approved AI actions execute immediately instead of triggering a second /requests review.
  let request: Awaited<ReturnType<typeof createCommandRequest>>;
  try {
    request = await createCommandRequest(
      { ...commandRequestPayload, idempotencyKey: `ai-hosted-action:${actionId}` },
      {
        ...approver,
        currentTeamId: approver.currentTeamId ?? null,
      },
      undefined,
      async (tx, commandRequestId) => {
        // The endpoint receipts of this approval were read in this transaction: they must be the reviewed ones.
        await assertFrozenHostedEndpoints(tx, action.serverId, params);
        await tx.aiHostedAction.updateMany({ where: { id: actionId }, data: { commandRequestId } });
      },
      {
        origin: "AI_CHAT",
        recordEndpointReceipts: true,
        approveOnCreate: {
          approverId: approver.userId,
          decisionSource: reviewDecisionSource,
          comment: "Approved AI hosted action",
        },
      },
    );
  } catch (error) {
    return recordArtifactCreationError(action, error);
  }

  await auditUserAction(
    approver.userId,
    "ai.hosted-action.execute",
    {
      actionId,
      commandRequestId: request.id,
      actionType: action.actionType,
      decisionSource: reviewDecisionSource,
      ...commandDigest(commandRequestPayload.command),
    },
    undefined,
    action.teamId ?? approver.currentTeamId ?? null,
  );
  await persistHostedArtifact(action, commandArtifact(request));
}

export async function confirmHostedAction(
  actionId: string,
  requester: HostedActionSession,
  options?: ConfirmHostedActionOptions,
): Promise<HostedCommandDecisionResult | void> {
  const actionScope = requester.currentTeamId
    ? { teamId: requester.currentTeamId }
    : teamWhere(sessionForTeamScope(requester)!);
  const action = await prisma.aiHostedAction.findFirst({
    where: { id: actionId, requesterId: requester.userId, ...actionScope },
  });
  if (!action) throw new NotFoundError(t("backend.ai.actionNotFoundOrNotAuthorizedToConfirm"));
  if (options?.editedCommand !== undefined && action.actionType !== "execute_command") {
    throw new ValidationError(t("apiAiChat.editedCommandOnly"));
  }
  if (action.status !== "PENDING_APPROVAL") throw new BusinessError(t("backend.ai.actionIsNotPendingConfirmation"));
  if (action.autoApproved) throw new BusinessError(t("backend.ai.autoApprovedActionsDoNotRequireManualConfirmation"));
  if (!isHostedActionType(action.actionType)) throw new BusinessError(t("backend.ai.unsupportedActionType"));
  if (
    SERVERLESS_ACTION_TYPES.has(action.actionType) &&
    action.actionType !== "run_playbook" &&
    action.actionType !== "manage_cron" &&
    action.actionType !== "create_automation_task"
  ) {
    throw new BusinessError(t("backend.ai.listQueryToolsDoNotRequireCreatingA"));
  }

  const rawParams = JSON.parse(action.params) as Record<string, unknown>;

  if (isProtectedConfigAction(action.actionType, rawParams) && options?.acknowledgeCritical !== true) {
    throw new BusinessError(t("backend.ai.criticalAckRequired"));
  }

  if (
    (action.actionType === "create_automation_task" ||
      action.actionType === "manage_cron" ||
      action.actionType === "run_playbook") &&
    action.effectiveRisk === "critical" &&
    options?.acknowledgeCritical !== true
  ) {
    throw new BusinessError(t("backend.ai.criticalAckRequired"));
  }

  if (action.actionType === "create_automation_task") {
    await executeConfirmedAutomationAction(action, requester, actionScope);
    return;
  }

  if (action.actionType === "manage_cron") {
    await executeConfirmedCronAction(action, requester, actionScope);
    return;
  }

  // Cross-module: run_playbook queues a real Playbook run (not an SSH CommandRequest).
  if (action.actionType === "run_playbook") {
    await runPlaybookHostedAction(action, requester, actionScope, rawParams);
    return;
  }

  const missing = missingHostedPermission(requester, action.actionType);
  if (missing) throw new ForbiddenError(t("backend.ai.permissionDenied.required", { permission: missing }));
  if (!action.serverId) throw new BusinessError(t("backend.ai.noTargetVpsBoundCannotCreateCommandRequest"));

  // Strict editedCommand handling: execute_command ONLY, immutable serverId/serverQuery/serverSnapshot.
  let effectiveParams = rawParams;
  let edited = false;
  if (options?.editedCommand !== undefined) {
    const nextCmd = options.editedCommand;
    if (!nextCmd.trim() || nextCmd.length > 10_000 || nextCmd.includes("\0")) {
      throw new ValidationError(t("backend.ai.invalidActionParameters"));
    }
    const originalCommand = typeof rawParams.originalCommand === "string"
      ? rawParams.originalCommand
      : typeof rawParams.command === "string"
        ? rawParams.command
        : "";
    effectiveParams = { ...rawParams, originalCommand, command: nextCmd };
    edited = nextCmd !== originalCommand;
  }

  const commandRequestPayload = await buildAssistantCommandRequestPayload({
    tool: hostedActionTool(action),
    args: effectiveParams,
    userId: requester.userId,
    serverId: action.serverId,
    teamId: action.teamId ?? requester.currentTeamId ?? null,
  });

  const serverRow = await prisma.server.findFirst({
    where: { id: action.serverId, teamId: action.teamId ?? requester.currentTeamId ?? null },
    select: { operatingSystem: true },
  });
  const assessment = classifyCommandRisk(
    commandRequestPayload.command,
    typeof serverRow?.operatingSystem === "string" ? serverRow.operatingSystem : "LINUX",
  );
  const effectiveRisk = configRiskFloor(
    action.actionType,
    effectiveParams,
    maxRiskLevel(action.riskLevel as CommandRiskLevel, assessment.level),
  );
  const riskReasons = withProtectedReason(action.actionType, effectiveParams, assessment.reasons);
  // The layered policy of every target of this action, strictest wins.
  const { policies } = await resolveHostedPolicies({
    serverIds: hostedActionTargetIds({ serverId: action.serverId, targetServerIds: action.targetServerIds, params: effectiveParams }),
    fresh: true,
  });
  const submitterMayExecute = sessionHasPermission(requester, "command:execute");
  const decision = decideCommandApproval({
    policies,
    origin: "AI_CHAT",
    riskLevel: effectiveRisk,
    denylisted: assessment.denylisted,
    submitterMayExecute,
    requestedReview: false,
  });
  const canSelfApprove = maySelfReviewCommands(requester, policies.commandSelfReview);
  const criticalNeedsAck = (assessment.denylisted || effectiveRisk === "critical") && options?.acknowledgeCritical !== true;
  const runInlineDirect = submitterMayExecute && !decision.requiresApproval && !criticalNeedsAck;
  const runInlineSelfReview = submitterMayExecute && decision.requiresApproval && canSelfApprove && !criticalNeedsAck;
  const willExecuteInline = runInlineDirect || runInlineSelfReview;
  const decisionSource: CommandDecisionSource | undefined = runInlineSelfReview
    ? "SELF_REVIEW"
    : runInlineDirect
      ? "REQUESTER_CONFIRMED"
      : undefined;

  // Atomic compare-and-swap: persist edited command + reclassified risk inside the claim itself.
  const claimed = await claimPendingHostedAction(
    action,
    requester,
    actionScope,
    willExecuteInline ? "EXECUTING" : "APPROVED",
    {
      ...(edited ? { params: JSON.stringify(effectiveParams) } : {}),
      effectiveRisk,
      riskReasons,
      ...(decisionSource ? { decisionSource } : {}),
    },
  );
  if (claimed.count === 0) {
    throw new BusinessError(t("backend.ai.actionIsNotPendingConfirmationMayHaveJust"));
  }

  let request: Awaited<ReturnType<typeof createCommandRequest>>;
  try {
    request = await createCommandRequest(
      {
        ...commandRequestPayload,
        approvalRequired: !willExecuteInline,
        idempotencyKey: `ai-hosted-action:${actionId}`,
      },
      { ...requester, currentTeamId: requester.currentTeamId ?? null },
      undefined,
      async (tx, commandRequestId) => {
        // Refuse a target repointed since the card was proposed (rows locked until this request commits).
        await assertFrozenHostedEndpoints(tx, action.serverId, effectiveParams);
        await tx.aiHostedAction.updateMany({ where: { id: actionId }, data: { commandRequestId } });
      },
      {
        origin: "AI_CHAT",
        recordEndpointReceipts: true,
        ...(runInlineSelfReview
          ? {
              approveOnCreate: {
                approverId: requester.userId,
                decisionSource: "SELF_REVIEW" as const,
                comment: "Confirmed and self-approved inline on AI assistant",
              },
            }
          : decisionSource
            ? { decisionSource }
            : {}),
      },
    );
  } catch (error) {
    await recordArtifactCreationError(action, error);
    return;
  }

  await auditUserAction(
    requester.userId,
    request.requiresApproval ? "ai.hosted-action.submit" : "ai.hosted-action.execute",
    {
      actionId,
      commandRequestId: request.id,
      actionType: action.actionType,
      effectiveRisk,
      decisionSource: decisionSource ?? null,
      requiresApproval: request.requiresApproval,
      edited,
      ...commandDigest(commandRequestPayload.command),
    },
    undefined,
    action.teamId ?? requester.currentTeamId ?? null,
  );
  await persistHostedArtifact(action, commandArtifact(request));
  return {
    executedInline: !request.requiresApproval,
    commandRequestId: request.id,
    requiresApproval: request.requiresApproval,
    status: request.requiresApproval ? "APPROVED" : "EXECUTING",
  };
}

export async function rejectHostedAction(actionId: string, actor: HostedActionSession, reason?: string) {
  const canApprove = sessionHasPermission(actor, "ai:action:approve");
  const approvalScope = actor.currentTeamId
    ? { teamId: actor.currentTeamId }
    : teamWhere(sessionForTeamScope(actor)!);
  // Scope approvers to the selected customer; requesters may only cancel self.
  const where = canApprove
    ? { id: actionId, status: "PENDING_APPROVAL" as const, ...approvalScope }
    : { id: actionId, status: "PENDING_APPROVAL" as const, requesterId: actor.userId, ...approvalScope };
  return withHostedToolWrite(actionId, async (tx) => {
    const claimed = await tx.aiHostedAction.updateMany({
      where,
      data: {
        status: "REJECTED",
        approverId: actor.userId,
        errorMessage:
          reason ||
          t(
            canApprove
              ? "backend.ai.approvalRejected"
              : "backend.ai.confirmationCancelled",
          ),
        // The terminal reply is written in this same transaction, so the card is settled now: the turn can be
        // continued (a REJECTED card with no completion time blocked /continue forever).
        completedAt: new Date(),
      },
    });
    if (claimed.count === 0) {
      const action = await tx.aiHostedAction.findFirst({
        where: canApprove
          ? { id: actionId, ...approvalScope }
          : { id: actionId, requesterId: actor.userId },
      });
      if (!action) {
        if (canApprove) throw new NotFoundError(t("backend.ai.actionNotFoundOrNotAuthorizedToApprove"));
        throw new NotFoundError(t("backend.ai.actionNotFoundOrNotAuthorizedToCancel"));
      }
      throw new BusinessError(canApprove ? t("backend.ai.actionIsNotPendingApproval") : t("backend.ai.actionIsNotPendingConfirmation"));
    }
    const action = await tx.aiHostedAction.findUniqueOrThrow({
      where: { id: actionId },
    });
    await persistHostedToolOutcome(action, {
      success: false,
      status: "REJECTED",
      error: action.errorMessage,
    }, tx);
    return action;
  });
}

// ── 获取待审批操作 ────────────────────────────────────────

function pendingActionScope(session: HostedActionSession) {
  return { status: "PENDING_APPROVAL" as const, requesterId: session.userId,
    conversation: { teamId: session.currentTeamId ?? null }, ...teamWhere(sessionForTeamScope(session)!) };
}

export async function getPendingActions(session: HostedActionSession, page?: { after?: string; take: number }) {
  const scope = pendingActionScope(session);
  const actions = await prisma.aiHostedAction.findMany({
    where: page?.after ? { AND: [scope, createdBeforeCursor(page.after)] } : scope,
    include: { message: { select: { id: true, conversationId: true, role: true, createdAt: true, ...ASSISTANT_ORIGIN_SELECT } } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: page?.take ?? 200,
  });
  const allServerIds = new Set<string>();
  for (const action of actions) {
    for (const sid of collectHostedActionServerIds(action)) allServerIds.add(sid);
  }
  // The shared predicate: a card's command, preview and targets need read AND connect on every target.
  const [grants, sources] = await Promise.all([loadServerDisclosureGrants(session, allServerIds),
    evaluateDisclosureDependencies(session, actions.map(cardSourceDependencies))]);
  return actions.map((row, index) => {
    const { message, ...fields } = row;
    const action = { ...fields, message: message && { id: message.id, conversationId: message.conversationId, role: message.role, createdAt: message.createdAt } };
    const { visible, allVisible, sourceHidden } = actionDisclosure(session, grants, row);
    return sources[index] && allVisible ? sanitizeHostedActionForVisibleServers(action, visible) :
      sanitizeHostedActionForVisibleServers({ ...action, ...((!sources[index] || sourceHidden) && { commandRequestId: null }), result: null, errorMessage: null }, new Set(), false);
  });
}

export async function getPendingActionPage(session: HostedActionSession, after?: string) {
  const take = 20;
  const [rows, total] = await Promise.all([
    getPendingActions(session, { after, take: take + 1 }),
    prisma.aiHostedAction.count({ where: pendingActionScope(session) }),
  ]);
  const last = rows[take - 1];
  return { actions: rows.slice(0, take), total,
    nextCursor: rows.length > take && last ? last.createdAt.getTime() + "." + last.id : null };
}

type ReviewedPlaybookCard = {
  actionId: string;
  conversationId: string;
  playbookId: string;
  targets: unknown;
  definitionSha256: string;
  riskInputsSha256: string;
};

/**
 * Hold the saved definition stable from comparison until its worker snapshot commits. Under the playbook lock the
 * definition, its rendered commands and their targets' operating systems must still be exactly what the card was
 * reviewed with, and the strictest execution-mode ceiling across every command target must still offer the tool.
 */
async function queueReviewedPlaybook(card: ReviewedPlaybookCard, actor: HostedActionSession) {
  const { queuePlaybookRunWithClient } = await import("@/lib/playbook/run-queue");
  const { auditUserAction } = await import("@/lib/audit/service");
  const session = { ...actor, currentTeamId: actor.currentTeamId ?? null };
  const { playbookId, actionId } = card;
  const { run, teamId, stepCount } = await prisma.$transaction(async (tx) => {
    await lockForTransaction(tx, "playbook-lifecycle", playbookId);
    await tx.$queryRaw`SELECT id FROM playbooks WHERE id = ${playbookId} FOR SHARE`;
    const playbook = await tx.playbook.findFirst({
      where: { id: playbookId, enabled: true, ...playbookTeamWhere(session) },
      select: { id: true, name: true, steps: true, chainRetry: true, createdById: true, teamId: true },
    });
    if (!playbook || !Array.isArray(playbook.steps)) throw new BusinessError(t("backend.ai.automationProposalChanged"));
    const serverIds = playbookTargets(playbook.steps);
    if (JSON.stringify(card.targets) !== JSON.stringify(serverIds)) throw new BusinessError(t("backend.ai.automationProposalChanged"));
    const steps = playbook.steps as unknown as PlaybookStep[];
    if (steps.some((step) => step.type === "run_command") && !sessionHasPermission(session, "command:execute")) {
      throw new ForbiddenError(t("backend.ai.permissionDenied.required", { permission: "command:execute" }));
    }
    const targetRows = await loadPlaybookTargets(serverIds, session, tx);
    if (!targetRows) throw new BusinessError(t("backend.ai.automationSelectedTargetsUnavailable"));
    // The mode ceiling of every command target, now, under the playbook lock (plan-only excludes the tool).
    await assertHostedActionModeInTransaction(tx, card.conversationId, "run_playbook", actor, { servers: targetRows });
    await lockReviewedPlaybookRisk(tx, renderPlaybookCommands(steps), card.riskInputsSha256);
    const queued = await queuePlaybookRunWithClient({
      client: tx, playbook: { ...playbook, steps }, dryRun: false,
      createdById: actor.userId, triggerKey: "ai-hosted-action:" + actionId,
      triggerContext: { source: "ai_hosted_action", hostedActionId: actionId },
      reviewed: { definitionSha256: card.definitionSha256, riskInputsSha256: card.riskInputsSha256 },
    });
    return { run: queued.run, teamId: playbook.teamId, stepCount: steps.length };
  });
  await auditUserAction(actor.userId, "playbook.run", { playbookId, runId: run.id, dryRun: false, status: run.status, stepCount }, undefined, teamId);
  return run;
}

/**
 * Queue the Playbook run a `run_playbook` action asks for. Shared by the
 * requester's confirmation and an approver's approval (A7-03): approval used
 * to refuse the action as a "query tool", so Playbook actions could only ever
 * be self-confirmed.
 */
async function runPlaybookHostedAction(
  action: Awaited<ReturnType<typeof prisma.aiHostedAction.findFirstOrThrow>>,
  actor: HostedActionSession,
  actionScope: Record<string, unknown>,
  params: Record<string, unknown>,
) {
  if (!sessionHasPermission(actor, "playbook:run")) {
    throw new ForbiddenError(t("backend.ai.missingPermissionPlaybookRun"));
  }
  const playbook = await resolvePlaybookId(params, actor);
  if (!playbook) throw new BusinessError(t("backend.ai.playbookNotFoundOrOutsideTeamScope"));

  // Only a card that froze the reviewed definition can be run: one proposed before the digests were recorded (or
  // one whose playbook has changed since) needs a new proposal. Checked here first so a stale card is refused
  // before it is claimed, and again under the playbook lock when the run is queued.
  const definitionSha256 = typeof params.definitionSha256 === "string" ? params.definitionSha256 : null;
  const riskInputsSha256 = typeof params.riskInputsSha256 === "string" ? params.riskInputsSha256 : null;
  if (!definitionSha256 || !riskInputsSha256 || !Array.isArray(params.targetServerIds) ||
      params.serverId || params.serverQuery || action.serverId ||
      JSON.stringify(params.targetServerIds) !== JSON.stringify(playbookTargets(playbook.steps)) ||
      playbookDefinitionSha256({ steps: playbook.steps, chainRetry: playbook.chainRetry, teamId: playbook.teamId ?? null }) !== definitionSha256) {
    throw new BusinessError(t("backend.ai.automationProposalChanged"));
  }
  const claimed = await claimPendingHostedAction(action, actor, actionScope, "APPROVED");
  if (claimed.count === 0) {
    throw new BusinessError(t("backend.ai.actionIsNotPendingConfirmationMayHaveJust"));
  }

  let run: { id: string; status: string };
  try {
    run = await queueReviewedPlaybook({
      actionId: action.id,
      conversationId: action.conversationId,
      playbookId: playbook.id,
      targets: params.targetServerIds,
      definitionSha256,
      riskInputsSha256,
    }, actor);
  } catch (error) {
    return recordArtifactCreationError(action, error);
  }
  await persistHostedArtifact(action, playbookArtifact(playbook.id, playbook.name, run));
}
