import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { getServerLocale } from "@/lib/i18n/server-locale-cookie";
import { localizeStoredText } from "@/lib/i18n/stored-sentences";
import { Prisma } from "@prisma/client";
import { firstRunFailures } from "@/lib/command";
import { auditUserAction } from "@/lib/auth/audit-log";
import { liveCustomerRowsWhere, activeCustomerTeamWhere, rawActiveCustomerScope, type TeamSession } from "@/lib/auth/team-scope";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { toJsonValue } from "@/lib/db/json";
import { BusinessError, ConflictError, NotFoundError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { canAlertRuleTargetTeam } from "@/lib/monitoring";
import { getPlaybookDefinition, mayReadCommandSteps, narrowPlaybook } from "./definition-queries";
import { queuePlaybookRunWithClient } from "./run-queue";
import { projectRunSteps } from "./run-steps";
import { assertPlaybookCommandStepsInScope } from "./step-scope";
import { projectTriggerContexts } from "./trigger-context";
import type { PlaybookRecord, PlaybookRunRecord, PlaybookStepResult } from "./types";
import { redactRunHistory } from "./webhook-result";

type RawPlaybookRun = {
  id: string;
  teamId: string | null;
  playbookId: string;
  status: string;
  dryRun: boolean;
  triggerContext: unknown;
  triggerKey: string | null;
  stepResults: unknown;
  executionState: unknown;
  errorMessage: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
};

function narrowPlaybookRun(row: RawPlaybookRun, triggerContext: unknown, showCommands: boolean, stepPlan: PlaybookRunRecord["stepPlan"]): PlaybookRunRecord {
  return {
    id: row.id,
    playbookId: row.playbookId,
    status: row.status as PlaybookRunRecord["status"],
    dryRun: row.dryRun,
    triggerContext,
    triggerKey: row.triggerKey,
    stepPlan,
    ...redactRunHistory(row.executionState, row.stepResults, row.errorMessage, showCommands),
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    createdById: row.createdById,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function reconcileTerminalPlaybookJobs(db: Prisma.TransactionClient, scope?: { playbookId?: string; jobId?: string }) {
  return db.$executeRaw`UPDATE playbook_runs r
    SET status = CASE WHEN j.status = 'CANCELLED' THEN 'cancelled'
                      WHEN j.status = 'COMPLETED' AND COALESCE(j.result->>'status', '') <> 'failed' THEN 'completed'
                      ELSE 'failed' END::"PlaybookRunStatus",
        "errorMessage" = CASE WHEN j.status = 'FAILED' OR j.result->>'status' = 'failed'
                              THEN ${encodeStructuredMessage({ code: "backend.job.parentDurableJobAttemptsExhausted" })} ELSE NULL END,
        "completedAt" = COALESCE(j."completedAt", (now() AT TIME ZONE 'UTC')), "updatedAt" = (now() AT TIME ZONE 'UTC')
    FROM jobs j WHERE r."jobId" = j.id AND j.type = 'playbook.run'
      AND r.status IN ('queued', 'running') AND j.status IN ('FAILED', 'CANCELLED', 'COMPLETED')
      ${scope?.playbookId ? Prisma.sql`AND r."playbookId" = ${scope.playbookId}` : Prisma.empty}
      ${scope?.jobId ? Prisma.sql`AND j.id = ${scope.jobId}` : Prisma.empty}`;
}

async function projectRuns(rows: RawPlaybookRun[], session?: TeamSession): Promise<PlaybookRunRecord[]> {
  const showCommands = mayReadCommandSteps(session);
  const [locale, contexts, plans] = await Promise.all([
    getServerLocale(),
    session && projectTriggerContexts(rows.map(row => row.triggerContext), session),
    projectRunSteps(rows, showCommands, session),
  ]);
  const runs = rows.map((row, index) => narrowPlaybookRun(row, contexts ? contexts[index] : row.triggerContext, showCommands, plans[index]!));
  const failedStep = (run: PlaybookRunRecord) => run.status === "failed" ? run.stepResults.find((step) => step.status === "failed" && step.commandRequestId) : undefined;
  const ids = runs.flatMap((run) => failedStep(run)?.commandRequestId ?? []);
  const failures = session && ids.length ? await firstRunFailures(ids, session) : new Map();
  return runs.map((run) => {
    run.errorMessage = localizeStoredText(run.errorMessage, locale);
    for (const result of run.stepResults) if (result.error) result.error = localizeStoredText(result.error, locale) ?? "";
    const step = failedStep(run);
    const failure = step ? failures.get(step.commandRequestId!) : undefined;
    return failure ? { ...run, failure: { stepId: step!.stepId, serverName: failure.serverName, exitCode: failure.exitCode, stderr: failure.stderr } } : run;
  });
}

export async function getPlaybookRun(id: string, session: TeamSession): Promise<PlaybookRunRecord | null> {
  const scope = activeCustomerTeamWhere(session);
  const row = await prisma.playbookRun.findFirst({ where: { AND: [{ id }, scope, { playbook: scope }] } });
  if (!row) return null;
  const [run] = await projectRuns([row], session);
  return run ?? null;
}

export async function listPlaybookRuns(
  playbookId: string,
  session?: TeamSession,
): Promise<PlaybookRunRecord[]> {
  // Ensure the parent playbook itself is in scope before leaking run history.
  if (session) {
    const playbook = await getPlaybookDefinition(playbookId, session);
    if (!playbook) throw new NotFoundError(t("backend.playbook.notFound"));
  }
  const rows = await prisma.playbookRun.findMany({
    where: { playbookId, ...(session ? activeCustomerTeamWhere(session) : liveCustomerRowsWhere()), playbook: session ? activeCustomerTeamWhere(session) : liveCustomerRowsWhere() },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  return projectRuns(rows, session);
}

/** Batch-load recent runs for many playbooks (avoids N+1 getPlaybook+findMany). */
export async function listRecentPlaybookRunsForPlaybooks(
  playbookIds: string[],
  session?: TeamSession,
  perPlaybook = 5,
): Promise<Record<string, PlaybookRunRecord[]>> {
  const out: Record<string, PlaybookRunRecord[]> = {};
  for (const id of playbookIds) out[id] = [];
  if (playbookIds.length === 0) return out;
  // The newest `perPlaybook` runs of EACH playbook, ranked in the database.
  // One newest-first window over all of them (playbooks × perPlaybook rows)
  // was filled by a busy playbook, and the others showed no history at all.
  const ranked = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM (
      SELECT id, ROW_NUMBER() OVER (PARTITION BY "playbookId" ORDER BY "createdAt" DESC, id DESC) AS position
      FROM playbook_runs
      WHERE "playbookId" = ANY(${playbookIds}::text[])
        AND EXISTS (SELECT 1 FROM playbooks p WHERE p.id = playbook_runs."playbookId" AND p."teamId" IS NOT DISTINCT FROM playbook_runs."teamId")
        ${session ? Prisma.sql`AND ${rawActiveCustomerScope(session, Prisma.sql`playbook_runs."teamId"`)}` : Prisma.sql`AND NOT EXISTS (SELECT 1 FROM teams t WHERE t.id = playbook_runs."teamId" AND t."deletedAt" IS NOT NULL)`}
    ) ranked
    WHERE position <= ${perPlaybook}`;
  const rows = await prisma.playbookRun.findMany({
    where: {
      id: { in: ranked.map((row) => row.id) },
      ...(session ? activeCustomerTeamWhere(session) : liveCustomerRowsWhere()),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  for (const row of await projectRuns(rows, session)) {
    const list = out[row.playbookId] ?? (out[row.playbookId] = []);
    if (list.length >= perPlaybook) continue;
    list.push(row);
  }
  return out;
}

/**
 * Persist a queued run and enqueue the durable parent job. The API returns
 * immediately; the playbook worker owns execution, retries and recovery.
 */
export async function runPlaybook(input: {
  playbookId: string;
  dryRun: boolean;
  triggerContext?: unknown;
  createdById?: string;
  session?: TeamSession;
  sourceAlertTeamId?: string | null;
  sourceAlertServerId?: string;
}): Promise<PlaybookRunRecord> {
  const releaseLock = await acquireAdvisoryLock("playbook-lifecycle", input.playbookId);
  let narrowedPlaybook: PlaybookRecord;
  let run: RawPlaybookRun;
  const requesterId = input.session?.userId ?? input.createdById ?? null;
  // The run belongs to the playbook's customer, which is not necessarily the
  // caller's current one (a platform administrator can queue across customers).
  let auditTeamId: string | null = null;
  try {
    const scope = input.session ? activeCustomerTeamWhere(input.session) : liveCustomerRowsWhere();
    const playbook = await prisma.playbook.findFirst({
      where: { id: input.playbookId, ...scope },
    });
    if (!playbook || !canAlertRuleTargetTeam(input.sourceAlertTeamId, playbook.teamId)) {
      throw new NotFoundError(
        t("backend.playbook.notFoundWithId", { id: input.playbookId }),
      );
    }
    narrowedPlaybook = narrowPlaybook(playbook);
    auditTeamId = playbook.teamId ?? null;
    // A dry run plans the chain and touches nothing, so a playbook can be checked before it is switched on.
    // Running it for real stays refused while it is disabled.
    if (!narrowedPlaybook.enabled && !input.dryRun) {
      throw new BusinessError(
        t("backend.playbook.disabledWithId", { id: input.playbookId }),
      );
    }

    if (input.session && !input.dryRun) {
      await assertPlaybookCommandStepsInScope(narrowedPlaybook.steps, input.session);
    }
    const queued = await prisma.$transaction((tx) =>
      queuePlaybookRunWithClient({
        client: tx,
        playbook: {
          id: playbook.id,
          name: playbook.name,
          steps: narrowedPlaybook.steps,
          chainRetry: playbook.chainRetry,
          createdById: playbook.createdById,
          teamId: playbook.teamId ?? null,
        },
        dryRun: input.dryRun,
        triggerContext: input.triggerContext,
        sourceAlert: input.sourceAlertTeamId === undefined ? undefined : { serverId: input.sourceAlertServerId, teamId: input.sourceAlertTeamId },
        createdById: requesterId,
      }),
    );
    run = queued.run;
  } finally {
    await releaseLock();
  }

  if (requesterId) {
    await auditUserAction(
      requesterId,
      input.dryRun ? "playbook.dry-run" : "playbook.run",
      {
        playbookId: input.playbookId,
        runId: run.id,
        dryRun: input.dryRun,
        status: "queued",
        stepCount: narrowedPlaybook.steps.length,
      },
      undefined,
      auditTeamId,
    );
  }
  return (await projectRuns([run], input.session))[0]!;
}

const ACTIVE_PLAYBOOK_RUN_STATUSES = ["queued", "running"] as const;
const CANCELLABLE_STEP_COMMAND_STATUSES = ["PENDING_APPROVAL", "APPROVED", "RUNNING"] as const;

/**
 * Stop a queued or running run.
 *
 * The run row is the executor's fence: every progress write, lease check and command creation of the chain requires
 * `status = 'running'`, so flipping it to `cancelled` first means the worker dispatches nothing further (its next
 * check loses the lease and it lets go without touching the row). The durable job is cancelled in the same
 * transaction so it is neither reclaimed nor retried, and only then is the step's live command request cancelled:
 * that stops the remote process, which cancelling the chain alone would leave running to completion.
 */
export async function cancelPlaybookRun(input: {
  playbookId: string;
  runId: string;
  session: TeamSession;
}): Promise<PlaybookRunRecord> {
  const scope = activeCustomerTeamWhere(input.session);
  const where = { AND: [{ id: input.runId, playbookId: input.playbookId }, scope, { playbook: scope }] };
  const row = await prisma.playbookRun.findFirst({ where });
  if (!row) throw new NotFoundError(t("backend.playbook.runNotFound"));
  // Asked twice (two tabs, a double click): the run is already where the caller wants it.
  if (row.status === "cancelled") return (await projectRuns([row], input.session))[0]!;
  if (!ACTIVE_PLAYBOOK_RUN_STATUSES.some((status) => status === row.status)) {
    throw new ConflictError(t("backend.playbook.runAlreadyFinished"));
  }

  const now = new Date();
  const cancelled = await prisma.$transaction(async (tx) => {
    const claimed = await tx.playbookRun.updateMany({
      where: { id: row.id, status: { in: [...ACTIVE_PLAYBOOK_RUN_STATUSES] } },
      data: { status: "cancelled", completedAt: now, errorMessage: null },
    });
    if (claimed.count === 0) return false;
    // Read after the flip: the executor can no longer write, so this is the final progress.
    const latest = await tx.playbookRun.findUnique({ where: { id: row.id }, select: { stepResults: true } });
    const results = (Array.isArray(latest?.stepResults) ? latest.stepResults : []) as unknown as PlaybookStepResult[];
    if (results.some((result) => result?.status === "running")) {
      await tx.playbookRun.update({
        where: { id: row.id },
        data: {
          stepResults: toJsonValue(results.map((result) => result?.status === "running"
            // The step did not finish. Its receipt keeps what it had (the command link, a dispatched marker).
            ? { ...result, status: "skipped", completedAt: now.toISOString(), summary: "run cancelled", summaryCode: "run_cancelled" }
            : result)),
        },
      });
    }
    if (row.jobId) {
      await tx.job.updateMany({
        where: { id: row.jobId, type: "playbook.run", status: { in: ["PENDING", "RUNNING"] } },
        data: {
          status: "CANCELLED", cancelledAt: now, completedAt: now, progress: null,
          workerId: null, workerHeartbeatAt: null, leaseExpiresAt: null,
        },
      });
    }
    return true;
  });

  const cancelledCommandIds: string[] = [];
  if (cancelled) {
    // By the executor's idempotency key rather than the receipts: a command created just before the flip may not
    // have reached `stepResults` yet. A command created after it cannot exist (its transaction checks the fence).
    const commands = await prisma.commandRequest.findMany({
      where: {
        idempotencyKey: { startsWith: `playbook:${row.id}:step:` },
        teamId: row.teamId,
        status: { in: [...CANCELLABLE_STEP_COMMAND_STATUSES] },
      },
      select: { id: true },
    });
    if (commands.length > 0) {
      const { cancelCommandRequest } = await import("@/lib/command/service");
      for (const command of commands) {
        try {
          await cancelCommandRequest({
            commandRequestId: command.id,
            actorId: input.session.userId,
            reason: `Playbook run ${row.id} was cancelled`,
          });
          cancelledCommandIds.push(command.id);
        } catch {
          // It finished by itself in the meantime: nothing left to stop.
        }
      }
    }
    // Recorded under the run action (the audit labels have no separate "cancel" entry): the detail says what happened.
    await auditUserAction(
      input.session.userId,
      "playbook.run",
      {
        playbookId: row.playbookId,
        runId: row.id,
        dryRun: row.dryRun,
        status: "cancelled",
        cancelled: true,
        cancelledCommandRequestIds: cancelledCommandIds,
      },
      "WARNING",
      row.teamId ?? null,
    );
    const { publishOperationTasksUpdated } = await import("@/lib/notification/operation-task-events");
    publishOperationTasksUpdated({ source: "job", teamId: row.teamId ?? null, ownerUserId: row.createdById ?? null });
  }

  const after = await prisma.playbookRun.findFirst({ where });
  if (!after) throw new NotFoundError(t("backend.playbook.runNotFound"));
  // Lost the race to the worker finishing the chain: say so instead of reporting a cancellation that did not happen.
  if (!cancelled && after.status !== "cancelled") throw new ConflictError(t("backend.playbook.runAlreadyFinished"));
  return (await projectRuns([after], input.session))[0]!;
}
