import type { Prisma } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { playbookTeamWhere, serverTeamWhere } from "@/lib/auth/team-scope";
import { classifyCommandRiskForTargets, maxRiskLevel, type CommandRiskLevel } from "@/lib/command/risk-classifier";
import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { BusinessError, ForbiddenError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import {
  playbookDefinitionSha256,
  lockReviewedPlaybookRisk,
  playbookRiskInputsSha256,
  renderPlaybookCommands,
  playbookReviewSteps,
  type PlaybookRiskTarget,
} from "@/lib/playbook/execution-definition";
import type { PlaybookStep } from "@/lib/playbook/types";
import { assertHostedActionModeInTransaction, claimPendingHostedAction } from "./hosted-action-mode";
import { persistHostedArtifact, playbookArtifact, recordArtifactCreationError } from "./hosted-artifacts";
import { HOSTED_ENDPOINT_SELECT } from "./hosted-endpoint";
import {
  HostedNonDisclosingError,
  markNonDisclosingError,
  resolvePlaybookId,
  sessionForTeamScope,
  type HostedActionSession,
} from "./hosted-helpers";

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

export async function materializePlaybookProposal(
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
 * requester's confirmation and an approver's approval: approval used
 * to refuse the action as a "query tool", so Playbook actions could only ever
 * be self-confirmed.
 */
export async function runPlaybookHostedAction(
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
