import { JobStatus, Prisma } from "@prisma/client";

import { beginJobClaim } from "./claim-context";
import { jobClaimsAllowed } from "./drain";
import { config } from "@/lib/config/env";
import { encrypt } from "@/lib/crypto/service";
import { prisma } from "@/lib/db";
import { stringifyWithBigInt } from "@/lib/format/bigint-json";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { getRuntimeSettingNumberCached } from "@/lib/settings/runtime-cache";
import { publishOperationTasksUpdated } from "@/lib/notification/operation-task-events";
import { isRecord } from "@/lib/type-guards";

import {
  DEFAULT_LEASE_MS,
  futureFrom,
  recordJobEventWithClient,
  type ClaimJobOptions,
  type EnqueueJobInput,
} from "./service-internals";

function sanitizeAttempts(value: number | undefined) {
  if (typeof value !== "number" || !Number.isFinite(value)) return getRuntimeSettingNumberCached("jobs.defaultMaxAttempts");
  return Math.max(1, Math.floor(value));
}

export async function enqueueJob(
  input: EnqueueJobInput,
  client: Prisma.TransactionClient | typeof prisma = prisma,
) {
  const type = input.type.trim();
  const priority = input.priority ?? 0;
  // Inspect what Prisma will store, including a payload whose toJSON supplies the secrets.
  const payload = JSON.parse(stringifyWithBigInt(input.payload ?? {})) as Prisma.JsonValue;
  const stored = isRecord(payload) && payload.secrets !== undefined
    ? { ...payload, secrets: encrypt(JSON.stringify(payload.secrets)) }
    : payload ?? Prisma.JsonNull;
  const job = await client.job.create({
    data: {
      type,
      title: input.title.trim(),
      payload: stored,
      createdBy: input.createdBy ?? null,
      teamId: input.teamId ?? null,
      priority,
      maxAttempts: sanitizeAttempts(input.maxAttempts),
      availableAt: input.availableAt ?? new Date(),
      targetStorageNodeId: input.targetStorageNodeId ?? null,
      targetServerId: input.targetServerId ?? null,
    },
  });
  // The event must be written with the SAME client that created the job row.
  // When `client` is a transaction, the job row is invisible to other
  // connections until commit, so a fire-and-forget write through the global
  // prisma client violates `job_events_jobId_fkey` and the "enqueued" event is
  // silently lost (observed on scheduled-task.tick, which enqueues inside a
  // transaction: 4081 jobs but only 1501 enqueued events).
  await recordJobEventWithClient(
    {
      jobId: job.id,
      type: "enqueued",
      message: encodeStructuredMessage({
        code: "jobEventsDialog.message.enqueued",
        params: { type, priority },
      }),
      level: "info",
      workerId: null,
      payload: {
        type: job.type,
        title: job.title,
        priority: job.priority,
        createdBy: job.createdBy,
      },
    },
    client,
  );
  if (client === prisma && job.type !== "archive-extraction-intent") {
    publishOperationTasksUpdated({
      source: "job",
      teamId: job.teamId ?? null,
      ownerUserId: job.createdBy ?? null,
    });
  }
  return job;
}

export async function claimNextJob(options: ClaimJobOptions) {
  const intakeOpen = () => jobClaimsAllowed() && options.canClaim?.() !== false;
  if (!intakeOpen()) return null;
  const binding = beginJobClaim();
  const maxGlobal = config.job.maxConcurrentGlobal;
  const maxPerTeam = config.job.maxConcurrentPerTeam;
  const maxPerUser = config.job.maxConcurrentPerUser;
  const maxPerNode = config.job.maxConcurrentPerNode;
  const agingSeconds = Math.max(1, config.job.priorityAgingSeconds ?? 60);

  const job = await prisma.$transaction(async (tx) => {
    // Serialize count-and-claim only when caps are enabled. Row locks alone
    // cannot protect a shared budget when workers claim different jobs.
    if (maxGlobal > 0 || maxPerTeam > 0 || maxPerUser > 0 || maxPerNode > 0) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(45085, 0)`;
    }
    if (!intakeOpen()) return null;
    // Jobs may become due and other leases may expire while we wait for the pool and admission lock.
    const now = options.now ?? new Date();
    // Playbooks wait for separately claimed commands. Extraction intent rows never execute.
    const unmetered = ["playbook.run", "archive-extraction-intent"];
    const runningWhere: Prisma.JobWhereInput = {
      status: JobStatus.RUNNING, type: { notIn: unmetered }, leaseExpiresAt: { gte: now },
    };
    if (maxGlobal > 0) {
      const inFlight = await tx.job.count({ where: runningWhere });
      if (inFlight >= maxGlobal) return null;
    }
    const typeClause =
      options.types && options.types.length > 0
        ? Prisma.sql`AND j.type IN (${Prisma.join(options.types)})`
        : Prisma.empty;
    const active = Prisma.sql`r.type NOT IN (${Prisma.join(unmetered)}) AND r.status = 'RUNNING' AND r."leaseExpiresAt" >= ${now}`;
    // Apply budgets before LIMIT so saturated customers cannot hide other work.
    // The fairness count already covers all creators and job types in each team.
    const teamBudget = maxPerTeam > 0
      ? Prisma.sql`AND (j."teamId" IS NULL OR coalesce(running.n, 0) < ${maxPerTeam})`
      : Prisma.empty;
    // Build the saturated sets once per claim. Exclude nulls on both sides of NOT IN.
    const userBudget = maxPerUser > 0 ? Prisma.sql`AND (j."createdBy" IS NULL OR j."createdBy" NOT IN (
      SELECT r."createdBy" FROM jobs r WHERE ${active} AND r."createdBy" IS NOT NULL
      GROUP BY r."createdBy" HAVING count(*) >= ${maxPerUser}))` : Prisma.empty;
    const nodeBudget = maxPerNode > 0 ? Prisma.sql`AND (j."targetStorageNodeId" IS NULL OR j."targetStorageNodeId" NOT IN (
      SELECT r."targetStorageNodeId" FROM jobs r WHERE ${active} AND r."targetStorageNodeId" IS NOT NULL
      GROUP BY r."targetStorageNodeId" HAVING count(*) >= ${maxPerNode}))` : Prisma.empty;
    // NO KEY UPDATE, not UPDATE: writing one of the job's events holds its
    // row KEY SHARE (the foreign key check), which UPDATE conflicts with, so
    // SKIP LOCKED passed over a job whose "enqueued" event was still being
    // written — the tick workers' own fresh job, claimed one tick late. Two
    // claimers still exclude each other; the claim changes no key column.
    // PostgreSQL arrays compare null elements as equal and support a hash join.
    // Keep customer and creator in distinct positions even if the ids coincide.
    const [row] = await tx.$queryRaw<Array<{ id: string }>>`
      WITH running AS MATERIALIZED (
        SELECT ARRAY[r."teamId", CASE WHEN r."teamId" IS NULL THEN r."createdBy" END] AS owner, count(*) AS n
        FROM jobs r WHERE ${active} GROUP BY 1
      ) SELECT j.id FROM jobs j LEFT JOIN running
        ON running.owner = ARRAY[j."teamId", CASE WHEN j."teamId" IS NULL THEN j."createdBy" END]
      WHERE j.attempts < j."maxAttempts"
        AND (
          (j.status = 'PENDING' AND j."availableAt" <= ${now})
          OR (j.status = 'RUNNING' AND j."leaseExpiresAt" < ${now})
        )
        ${typeClause} ${teamBudget} ${userBudget} ${nodeBudget}
      ORDER BY (j.priority::numeric + floor(greatest(extract(epoch FROM (${now}::timestamp - j."availableAt")), 0) / ${agingSeconds})) DESC,
        coalesce(running.n, 0) ASC,
        j."availableAt" ASC, j."createdAt" ASC, j.id ASC
      FOR NO KEY UPDATE OF j SKIP LOCKED
      LIMIT 1
    `;
    if (!row) return null;
    const candidate = await tx.job.findUnique({ where: { id: row.id } });
    if (!candidate) return null;
    if (maxPerUser > 0 && candidate.createdBy) {
      const inFlightForUser = await tx.job.count({
        where: { ...runningWhere, createdBy: candidate.createdBy },
      });
      if (inFlightForUser >= maxPerUser) return null;
    }
    if (maxPerNode > 0 && candidate.targetStorageNodeId) {
      const inFlightForNode = await tx.job.count({
        where: {
          ...runningWhere,
          targetStorageNodeId: candidate.targetStorageNodeId,
        },
      });
      if (inFlightForNode >= maxPerNode) return null;
    }
    if (!intakeOpen()) return null;
    const claimedAt = options.now ?? new Date();
    const claimed = await tx.job.updateMany({
      where: {
        id: candidate.id,
        attempts: candidate.attempts,
        OR: [
          { status: JobStatus.PENDING, availableAt: { lte: now } },
          { status: JobStatus.RUNNING, leaseExpiresAt: { lt: now } },
        ],
      },
      data: {
        status: JobStatus.RUNNING,
        attempts: { increment: 1 },
        startedAt: candidate.startedAt ?? claimedAt,
        workerId: options.workerId,
        workerHeartbeatAt: claimedAt,
        leaseExpiresAt: futureFrom(claimedAt, options.leaseMs ?? DEFAULT_LEASE_MS),
        errorMessage: null,
      },
    });
    if (claimed.count === 0) return null;
    const claimedJob = await tx.job.findUniqueOrThrow({ where: { id: candidate.id } });
    await recordJobEventWithClient(
      {
        jobId: claimedJob.id,
        type: "claimed",
        message: encodeStructuredMessage({
          code: "jobEventsDialog.message.claimed",
          params: { worker: options.workerId },
        }),
        workerId: options.workerId,
        payload: {
          type: claimedJob.type,
          title: claimedJob.title,
          priority: claimedJob.priority,
          attempts: claimedJob.attempts,
        },
      },
      tx,
    );
    return claimedJob;
  });
  if (job) {
    binding.claim = { id: job.id, workerId: options.workerId, attempts: job.attempts };
    if (job.type !== "archive-extraction-intent") {
      publishOperationTasksUpdated({
        source: "job",
        teamId: job.teamId ?? null,
        ownerUserId: job.createdBy ?? null,
      });
    }
  }
  return job;
}
