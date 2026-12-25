import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import type { Prisma } from "@prisma/client";
import { activeCustomerTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { t } from "@/lib/i18n/service-translations";
import type { CommandRiskLevel } from "./risk-level";

export type ScheduleTarget = { id: string; operatingSystem?: string | null; teamId?: string | null; policyTags?: string[] | null };

/**
 * Whether the approval policy lets this command run on these servers with nobody approving each run, and how severe
 * it is. The same scoped rows serve for the target OS and the customer/tag policy, on creation and on an edit.
 */
export async function judgeUnattendedSchedule(
  session: TeamSession,
  command: string,
  servers: readonly ScheduleTarget[],
  teamId: string | null,
): Promise<{ allowed: boolean; riskLevel: CommandRiskLevel; riskReasons: string[] }> {
  const [{ getScopedApprovalPolicies }, { decideCommandApproval }, { classifyCommandRiskForTargets }, { maySelfReviewCommands }] = await Promise.all([
    import("./approval-policy-settings"),
    import("./approval-policy"),
    import("./risk-classifier"),
    import("./review-scope"),
  ]);
  const { policies } = await getScopedApprovalPolicies({
    targets: servers.map((row) => ({
      serverId: row.id,
      teamId: row.teamId !== undefined ? row.teamId : teamId,
      policyTags: Array.isArray(row.policyTags) ? row.policyTags : [],
    })),
    fresh: true,
  });
  const risk = classifyCommandRiskForTargets(command, servers.map((row) => row.operatingSystem));
  const decision = decideCommandApproval({
    policies, origin: "SCHEDULED_TASK", riskLevel: risk.level, denylisted: risk.denylisted,
    submitterMayExecute: true, requestedReview: false,
  });
  return {
    allowed: policies.commandApprovalPolicy !== "always" && (!decision.requiresApproval || maySelfReviewCommands(session, policies.commandSelfReview)),
    riskLevel: risk.level, riskReasons: risk.reasons,
  };
}

/** `ScheduledTaskRun.status` of a run whose request expired unapproved. Neither a success nor a failure. */
export const SUPERSEDED_RUN_STATUS = "SUPERSEDED";

/**
 * Expire one request that is still waiting for approval. Compare-and-swap on the status, so a reviewer approving at
 * the same moment either wins (nothing expires) or finds the request gone. Returns whether this call expired it.
 */
export async function expireSupersededScheduledRequest(
  tx: Prisma.TransactionClient,
  commandRequestId: string,
  now: Date = new Date(),
  session?: TeamSession | null,
): Promise<boolean> {
  const claimed = await tx.commandRequest.updateMany({
    where: { id: commandRequestId, status: "PENDING_APPROVAL", ...(session && activeCustomerTeamWhere(session)) },
    data: { status: "CANCELLED", workerId: null, workerHeartbeatAt: null },
  });
  if (claimed.count === 0) return false;
  const message = t("backend.scheduled-task.requestSuperseded");
  await tx.commandTarget.updateMany({
    where: { commandRequestId, status: "PENDING_APPROVAL" },
    data: { status: "CANCELLED", stderr: message, exitCode: 130, finishedAt: now },
  });
  await tx.executionLog.create({ data: { commandRequestId, serverId: null, summary: message } });
  // Settled here, not by the reconcile pass: that would record it as a failed run and count it towards the
  // "failed twice in a row" notification.
  await tx.scheduledTaskRun.updateMany({
    where: { commandRequestId, status: "DISPATCHED" },
    data: { status: SUPERSEDED_RUN_STATUS, result: encodeStructuredMessage({ code: "backend.scheduled-task.requestSuperseded" }), completedAt: now },
  });
  return true;
}

export type ScheduledRequestStanding =
  /** Not a schedule's occurrence, or the newest one: may be reviewed. */
  | { state: "current" }
  /** Already expired, or a newer occurrence of the schedule exists: must not be approved. */
  | { state: "superseded"; scheduledTaskId: string; expire: boolean };

/**
 * Whether a schedule's request may still be approved. The worker expires older requests when it files a newer one;
 * this is the reviewer-side check of the same rule, for the moment in between and for rows from before it existed.
 */
export async function scheduledRequestStanding(
  db: Pick<Prisma.TransactionClient, "scheduledTaskRun">,
  commandRequestId: string,
): Promise<ScheduledRequestStanding> {
  const run = await db.scheduledTaskRun.findUnique({
    where: { commandRequestId },
    select: { scheduledTaskId: true, manual: true, dispatchedAt: true, status: true },
  });
  if (!run || run.manual) return { state: "current" };
  if (run.status === SUPERSEDED_RUN_STATUS) return { state: "superseded", scheduledTaskId: run.scheduledTaskId, expire: false };
  const newer = await db.scheduledTaskRun.findFirst({
    where: { scheduledTaskId: run.scheduledTaskId, manual: false, dispatchedAt: { gt: run.dispatchedAt } },
    select: { id: true },
  });
  return newer ? { state: "superseded", scheduledTaskId: run.scheduledTaskId, expire: true } : { state: "current" };
}
