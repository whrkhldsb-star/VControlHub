import { Prisma } from "@prisma/client";
import { canAlertRuleTargetTeam } from "@/lib/monitoring";
import { checkSamplingClaim } from "@/lib/monitoring/sampling-claim";
import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { computeLeaseMs } from "@/lib/job/lease";
import { heartbeatJob } from "@/lib/job/service";
import { auditSystemAction } from "@/lib/auth/audit-log";
import { acquireMonitoredAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { loadJobOwnerSession } from "@/lib/auth/owner-session";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { isGlobalTeamManager, liveCustomerRowsWhere } from "@/lib/auth/team-scope";
import { ForbiddenError } from "@/lib/errors";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { assertRequesterMayExecuteCommand } from "@/lib/auth/command-execution-authz";
import { executePlaybookChain } from "./executor";
import { playbookDefinitionSha256, reviewedPlaybookGuards } from "./execution-definition";
import { redactWebhookResult } from "./webhook-result";
import type { PlaybookStep, PlaybookStepResult } from "./types";
import { toJsonValue } from "@/lib/db/json";

export const PLAYBOOK_RUN_JOB_TYPE = "playbook.run";

/**
 * Thrown when the run's requester no longer qualifies to execute commands at
 * execution time (disabled / demoted / removed from the run's team). Terminal —
 * must not requeue, since retrying under the same revoked identity would loop.
 */
export class PlaybookAuthorizationError extends ForbiddenError {
  constructor(reason: string) {
    super(reason);
    this.name = "PlaybookAuthorizationError";
  }
}

async function assertRunOwner(requesterId: string | null, teamId: string | null) {
  const owner = requesterId ? await loadJobOwnerSession(requesterId, teamId) : null;
  if (!owner || !sessionHasPermission(owner, "playbook:run") || (teamId === null && !isGlobalTeamManager(owner))) {
    throw new PlaybookAuthorizationError(encodeStructuredMessage({ code: "backend.execution.ownerInactive" }));
  }
}

export const WORKER_ID = `${config.app.hostname || "vcontrolhub"}:playbook-run:${process.pid}`;
export const LEASE_MS = computeLeaseMs("playbook-run");

type Run = Prisma.PlaybookRunGetPayload<{ include: { playbook: true } }>;
type RunResult = { status: "completed" | "failed"; summary: string };
type Execution = {
  runId: string;
  jobId: string;
  signal?: AbortSignal;
  attempts?: number;
  maxAttempts: number;
  renew?: (message?: string) => Promise<void>;
};
type ExecutionState =
  | { schemaVersion: 1; stepsSnapshot: PlaybookStep[] }
  | {
      schemaVersion: 2; stepsSnapshot: PlaybookStep[]; actorId: string | null; chainRetry: number; sourceRuleTeamId?: string | null;
      /** A reviewed run (AI proposal): the digest of the definition that was confirmed (run-queue.ts). */
      definitionSha256?: string;
      riskInputsSha256?: string;
    };

function terminalJobResult(status: string, errorMessage: string | null | undefined): { status: "completed" | "failed"; summary: string } {
  // Job layer only distinguishes success vs non-success for completeJob();
  // cancelled maps to failed so the durable job is not requeued.
  return {
    status: status === "completed" ? "completed" : "failed",
    // A terminal row may predate webhook redaction. The job needs only its
    // failure status when reclaimed; never copy that historical error into a new event.
    summary: status === "cancelled" && errorMessage ? errorMessage : encodeStructuredMessage({ code: `backend.stored.run.${status}` }),
  };
}

function isAlertRunContext(context: Prisma.JsonValue): context is Prisma.JsonObject {
  return context !== null && typeof context === "object" && !Array.isArray(context)
    && (context.type === "alert_rule" || context.type === "capacity_forecast");
}

async function assertAlertRunScope(context: Prisma.JsonValue, playbookId: string, runTeamId: string | null, sourceTeamId?: string | null) {
  if (!isAlertRunContext(context)) return;
  const [rule, playbook] = await Promise.all([
    typeof context.alertRuleId === "string" ? prisma.alertRule.findUnique({
      where: {
        id: context.alertRuleId, enabled: true, playbookIds: { has: playbookId }, ...liveCustomerRowsWhere(),
        AND: [{ OR: [
          { serverIds: { isEmpty: true } },
          ...(typeof context.serverId === "string" ? [{ serverIds: { has: context.serverId } }] : []),
        ] }],
      },
      select: { teamId: true },
    }) : null,
    prisma.playbook.findUnique({ where: { id: playbookId, enabled: true, ...liveCustomerRowsWhere() }, select: { teamId: true } }),
  ]);
  if (!rule || !playbook || (sourceTeamId !== undefined && rule.teamId !== sourceTeamId) || playbook.teamId !== runTeamId || !canAlertRuleTargetTeam(rule.teamId, playbook.teamId)) {
    throw new PlaybookAuthorizationError(encodeStructuredMessage({ code: "backend.alert.oneOrMorePlaybookidsAreOutsideTheCurrent" }));
  }
  const host = typeof context.serverId === "string" && await prisma.server.findFirst({
    where: { id: context.serverId, ...(runTeamId === null ? {} : { teamId: runTeamId }), enabled: true, ...liveCustomerRowsWhere() },
    select: { id: true },
  });
  if (!host) throw new PlaybookAuthorizationError(encodeStructuredMessage({ code: "backend.alert.oneOrMoreServeridsAreOutsideTheCurrent" }));
}

async function authorizeRun(run: Run, maxAttempts: number) {
  const state = run.executionState as unknown as ExecutionState | null;
  // Old jobs only have their requester FK and the budget recorded on the job.
  // An old run with no attributable actor cannot safely inherit an owner.
  const requesterId = state?.schemaVersion === 2 ? state.actorId : run.createdById;
  await assertRunOwner(requesterId, run.teamId);
  const steps = state ? state.stepsSnapshot : run.playbook.steps as unknown as PlaybookStep[];
  const chainRetry = state?.schemaVersion === 2 ? state.chainRetry : maxAttempts - 1;
  const sourceTeamId = state?.schemaVersion === 2 ? state.sourceRuleTeamId : undefined;
  // A reviewed snapshot must still be the definition that was confirmed: a snapshot altered after it was queued
  // never runs (terminal, like any other authorization failure).
  const hosted = run.triggerKey?.startsWith("ai-hosted-action:") || (run.triggerContext && typeof run.triggerContext === "object" && !Array.isArray(run.triggerContext) && run.triggerContext.source === "ai_hosted_action");
  const reviewed = state?.schemaVersion === 2 && (hosted || state.definitionSha256 !== undefined || state.riskInputsSha256 !== undefined) ? state : null;
  if ((hosted && !reviewed) || (reviewed && (typeof reviewed.riskInputsSha256 !== "string" ||
      playbookDefinitionSha256({ steps, chainRetry, teamId: run.teamId ?? null }) !== reviewed.definitionSha256))) {
    throw new PlaybookAuthorizationError(encodeStructuredMessage({ code: "backend.ai.automationProposalChanged" }));
  }
  const guards = reviewed ? reviewedPlaybookGuards(steps, reviewed.riskInputsSha256!) : null;
  if (guards) await prisma.$transaction(guards.checkRun).catch(error => {
    if (error instanceof ForbiddenError) throw new PlaybookAuthorizationError(error.message);
    throw error;
  });
  const hasCommandStep = Array.isArray(steps) && steps.some((step) => step?.type === "run_command");
  if (hasCommandStep && !requesterId) {
    throw new Error(encodeStructuredMessage({ code: "backend.execution.ownerInactive" }));
  }

  // Membership and command authority can change after the snapshot was queued.
  if (hasCommandStep && !run.dryRun && requesterId) {
    const authz = await assertRequesterMayExecuteCommand(requesterId, run.teamId);
    if (!authz.ok) {
      throw new PlaybookAuthorizationError(authz.reason);
    }
  }
  return { requesterId, steps, chainRetry, sourceTeamId, guards };
}

async function resolveClaimRace(runId: string) {
  const latest = await prisma.playbookRun.findUnique({
    where: { id: runId },
    select: { status: true, errorMessage: true },
  });
  if (latest && ["completed", "failed", "cancelled"].includes(latest.status)) {
    return terminalJobResult(latest.status, latest.errorMessage);
  }
  throw new Error(encodeStructuredMessage({ code: "backend.stored.runUnavailable", params: { id: runId } }));
}

async function finalizeRun(input: {
  runId: string; jobId: string; playbookId: string; version: number; steps: PlaybookStep[];
  latest: Pick<Run, "teamId" | "dryRun">;
  chain: Awaited<ReturnType<typeof executePlaybookChain>>;
  checkLease: () => Promise<void>;
}): Promise<RunResult> {
  const { runId, jobId, playbookId, version, steps, latest, chain, checkLease } = input;
  const stepResults = chain.results.map((result) => redactWebhookResult(
    Array.isArray(steps) ? steps.find((step) => step?.id === result.stepId) : undefined, result,
  ));
  const failed = stepResults.find((result) => result.status === "failed");
  const failedError = failed?.error ?? null;
  const status = failed ? "failed" : "completed";
  // CAS finalize: never overwrite cancelled (or an already-terminal row)
  // written while the chain was in flight.
  await checkLease();
  const finalized = await prisma.playbookRun.updateMany({
    where: { id: runId, version, status: { in: ["queued", "running"] } },
    data: {
      status,
      stepResults: toJsonValue(stepResults),
      errorMessage: failedError,
      completedAt: new Date(),
    },
  });
  if (finalized.count === 0) {
    const after = await prisma.playbookRun.findUnique({
      where: { id: runId },
      select: { status: true, errorMessage: true },
    });
    return terminalJobResult(after?.status ?? "cancelled", after?.errorMessage);
  }
  // Terminal audit: queue-time playbook.run exists, but operators had no
  // audit trail when a step failed after the job was already queued.
  await auditSystemAction(
    status === "completed" ? "playbook.run.completed" : "playbook.run.failed",
    {
      playbookId,
      runId,
      jobId,
      status,
      dryRun: latest.dryRun,
      summary: chain.summary,
      failedStepId: failed?.stepId ?? null,
      failedError,
      stepCount: chain.results.length,
    },
    status === "completed" ? "INFO" : "WARNING",
    // The customer's auditors read the step summary and error of its run; a row of no customer only the
    // platform's administrators see.
    latest.teamId,
  );
  return { status, summary: chain.summary };
}

/**
 * The job's heartbeat text, which anyone who may see the job reads. A step is named by free text that can hold an
 * address with its query string, so text holding one is replaced.
 */
function heartbeatText(progress: string) {
  return /https?:\/\//i.test(progress) ? encodeStructuredMessage({ code: "backend.stored.playbookProgress" }) : progress;
}

export async function executePlaybookRun(input: Execution): Promise<RunResult> {
  const { runId, jobId, attempts, maxAttempts, renew } = input;
  let { signal } = input;
  const run = await prisma.playbookRun.findUnique({
    where: { id: runId },
    include: { playbook: true },
  });
  if (!run) throw new Error(encodeStructuredMessage({ code: "backend.playbook.runNotFound" }));
  if (["completed", "failed", "cancelled"].includes(run.status)) {
    return terminalJobResult(run.status, run.errorMessage);
  }

  const claimed = await prisma.playbookRun.updateMany({
    where: { id: runId, status: { in: ["queued", "running"] } },
    data: { status: "running", startedAt: run.startedAt ?? new Date(), errorMessage: null },
  });
  if (!claimed.count) return resolveClaimRace(runId);

  signal?.throwIfAborted();
  const { requesterId, steps, chainRetry, sourceTeamId, guards } = await authorizeRun(run, maxAttempts);

  // Serialize concurrent runs of the same playbook (shared target servers / commands).
  // Lock is per-playbook, so a reclaimed job may wait here while the original
  // worker finishes the same runId — re-check terminal status after acquire.
  const lock = await acquireMonitoredAdvisoryLock("playbook-execute", run.playbook.id);
  const generationKey = "playbook.lock." + run.playbook.id;
  signal = signal ? AbortSignal.any([signal, lock.signal]) : lock.signal;
  try {
    const latest = await prisma.playbookRun.findUnique({
      where: { id: runId },
      select: { status: true, errorMessage: true, stepResults: true, dryRun: true, teamId: true },
    });
    if (!latest) throw new Error(encodeStructuredMessage({ code: "backend.playbook.runNotFound" }));
    if (["completed", "failed", "cancelled"].includes(latest.status)) {
      return terminalJobResult(latest.status, latest.errorMessage);
    }
    await assertAlertRunScope(run.triggerContext, run.playbook.id, latest.teamId, sourceTeamId);

    // Ensure we still own a claimable row before dispatching side effects.
    const stillClaimable = await prisma.playbookRun.updateMany({
      where: { id: runId, status: { in: ["queued", "running"] } },
      data: { status: "running" },
    });
    if (!stillClaimable.count) return resolveClaimRace(runId);

    signal?.throwIfAborted();
    // Fence every older execution of this definition, even if its job lease still renews.
    await lock.assertHeld();
    const generations = await prisma.$queryRaw<{ id: string; version: number }[]>`WITH holder AS (
      INSERT INTO settings (key, value, "updatedAt") VALUES (${generationKey}, ${lock.generation}, (now() AT TIME ZONE 'UTC'))
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, "updatedAt" = (now() AT TIME ZONE 'UTC')
      WHERE settings.value::numeric < EXCLUDED.value::numeric RETURNING key
    ) UPDATE playbook_runs
      SET version = version + 1 WHERE "playbookId" = ${run.playbook.id} AND status = 'running'
      AND EXISTS (SELECT 1 FROM holder)
      AND EXISTS (SELECT 1 FROM jobs j WHERE j.id = ${jobId} AND j.status = 'RUNNING' AND j."workerId" = ${WORKER_ID}
        AND j."leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC') ${attempts === undefined ? Prisma.empty : Prisma.sql`AND j.attempts = ${attempts}`})
      RETURNING id, version`;
    const version = generations.find((r) => r.id === runId)?.version;
    if (version === undefined) throw new LeaseLostError(jobId);
    const checkLease = async (progress?: string) => {
      signal?.throwIfAborted();
      const current = await prisma.playbookRun.count({ where: { id: runId, version, status: "running" } }).catch(() => 0);
      if (!current) throw new LeaseLostError(jobId);
      if (renew) {
        await renew(progress);
      } else {
        const lease = await heartbeatJob(jobId, WORKER_ID, { attempts, leaseMs: LEASE_MS, progress }).catch(() => null);
        if (lease?.count !== 1) throw new LeaseLostError(jobId);
      }
      signal?.throwIfAborted();
    };
    const chain = await executePlaybookChain({
      signal, version, checkLease,
      reviewedCommand: guards?.checkCommand,
      checkWrite: async (tx) => {
        signal?.throwIfAborted();
        if (attempts !== undefined && signal) await checkSamplingClaim(tx, { jobId, workerId: WORKER_ID, attempts, signal });
        const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM playbook_runs
          WHERE id = ${runId} AND version = ${version} AND status = 'running'
          AND EXISTS (SELECT 1 FROM settings WHERE key = ${generationKey} AND value = ${lock.generation} FOR SHARE) FOR SHARE`;
        if (!rows.length) throw new LeaseLostError(jobId);
      },
      beforeDispatch: async () => {
        await checkLease();
        await assertRunOwner(requesterId, latest.teamId);
        await assertAlertRunScope(run.triggerContext, run.playbook.id, latest.teamId, sourceTeamId);
        await lock.assertHeld();
        const holder = await prisma.setting.findUnique({ where: { key: generationKey }, select: { value: true } });
        if (holder?.value !== lock.generation) throw new LeaseLostError(jobId);
        signal?.throwIfAborted();
      },
      playbook: {
        id: run.playbook.id,
        steps,
        chainRetry,
      },
      runId,
      dryRun: latest.dryRun,
      requesterId: requesterId ?? "system",
      teamId: latest.teamId,
      // Prefer post-lock stepResults so resume sees progress written by a prior owner.
      resumeResults: (latest.stepResults ?? run.stepResults ?? []) as unknown as PlaybookStepResult[],
      eventJobId: jobId,
      onProgress: (progress) => checkLease(heartbeatText(progress)),
    });
    return await finalizeRun({ runId, jobId, playbookId: run.playbook.id, version, steps, latest, chain, checkLease });
  } catch (error) {
    if (lock.signal.aborted) throw new LeaseLostError(jobId);
    throw error;
  } finally {
    await lock.release();
  }
}
