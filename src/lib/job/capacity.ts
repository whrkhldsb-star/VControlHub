import { Prisma } from "@prisma/client";
import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";

// A playbook waits for child commands. An extraction intent has no executor.
const unmetered = ["playbook.run", "archive-extraction-intent"];

/** A row lock cannot protect a budget shared by workers claiming different rows. */
export function lockCapacity(tx: Prisma.TransactionClient) {
  return tx.$executeRaw`SELECT pg_advisory_xact_lock(45085, 0)`;
}

export function activeExecutionSql(now: Date) {
  return Prisma.sql`r.type NOT IN (${Prisma.join(unmetered)}) AND r.status = 'RUNNING' AND r."leaseExpiresAt" >= ${now}`;
}

/** A sweep goes directly to RUNNING. When global capacity is full it waits for its next tick. */
export function admitSweep(input: { type: string; title: string; workerId: string; leaseMs: number }, canClaim: () => boolean) {
  const { type, title, workerId, leaseMs } = input;
  const create = (tx: Prisma.TransactionClient) => {
    if (!canClaim()) return null;
    const startedAt = new Date();
    return tx.job.create({
      data: {
        type, title, status: "RUNNING", workerId, payload: {}, attempts: 1, maxAttempts: 1,
        startedAt, workerHeartbeatAt: startedAt, leaseExpiresAt: new Date(startedAt.getTime() + leaseMs),
      },
    });
  };
  const maxGlobal = config.job.maxConcurrentGlobal;
  if (!(maxGlobal > 0)) return create(prisma);
  return prisma.$transaction(async tx => {
    await lockCapacity(tx);
    if (!canClaim()) return null;
    const [capacity] = await tx.$queryRaw<{ available: boolean }[]>`
      SELECT count(*) < ${maxGlobal} AS available FROM jobs r WHERE ${activeExecutionSql(new Date())}
    `;
    return capacity?.available ? create(tx) : null;
  });
}

/** All targets of a command share capacity with downloads, VPS backups and Quick Services.
 * UNION counts a job once on each server, even for a repeated legacy target. */
export function serverCapacity(maxPerServer: number) {
  if (!(maxPerServer > 0)) return { projection: Prisma.empty, busy: Prisma.empty, eligible: Prisma.empty };
  return {
    projection: Prisma.sql`, r.id, r."targetServerId",
      CASE WHEN r.type = 'command.execution' THEN r.payload->>'commandRequestId' END AS "commandRequestId"`,
    busy: Prisma.sql`, busy_servers AS MATERIALIZED (
      SELECT "serverId" FROM (
        SELECT id, "targetServerId" AS "serverId" FROM active WHERE "targetServerId" IS NOT NULL
        UNION
        SELECT a.id, t."serverId" FROM active a JOIN command_targets t USING ("commandRequestId")
      ) targets GROUP BY "serverId" HAVING count(*) >= ${maxPerServer}
    )`,
    eligible: Prisma.sql`
      AND (j."targetServerId" IS NULL OR j."targetServerId" NOT IN (SELECT "serverId" FROM busy_servers))
      AND (j.type <> 'command.execution' OR NOT EXISTS (
        SELECT 1 FROM command_targets t JOIN busy_servers b USING ("serverId")
        WHERE t."commandRequestId" = j.payload->>'commandRequestId'
      ))`,
  };
}
