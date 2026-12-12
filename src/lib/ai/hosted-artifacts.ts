import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { t } from "@/lib/i18n/service-translations";
import { scheduledAutomationTaskId } from "./automation-service";
import { SERVERLESS_ACTION_TYPES } from "./hosted-helpers";
import { projectCommandOutcomeToHostedAction } from "./hosted-outcome";
import { HOSTED_TOOLS } from "./hosted-tools";

type HostedActionRef = { id: string; conversationId: string; toolCallId: string | null };
type HostedArtifact = {
  status: "APPROVED" | "EXECUTING" | "COMPLETED";
  result: Record<string, unknown>;
  toolResult: Record<string, unknown>;
  commandRequestId?: string;
  /** True only for actions that have truly finished (cron, playbook queued, scheduled task created); false while a CommandRequest awaits review or runs. */
  terminal: boolean;
};

export function commandArtifact(command: { id: string; requiresApproval: boolean }): HostedArtifact {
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

export function automationArtifact(result: Record<string, unknown>): HostedArtifact {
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

export function playbookArtifact(playbookId: string, playbookName: string | undefined, run: { id: string; status: string }): HostedArtifact {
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

export async function persistHostedArtifact(action: HostedActionRef, artifact: HostedArtifact) {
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
export function withHostedToolWrite<T>(actionId: string, write: (tx: Prisma.TransactionClient) => Promise<T>) {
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

export async function persistHostedToolOutcome(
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

export type ClaimedAction = HostedActionRef & { actionType: string; params: string; teamId: string | null };

export function storedRecord(raw: string | null): Record<string, unknown> {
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
export async function recordArtifactCreationError(action: ClaimedAction, error: unknown) {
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
