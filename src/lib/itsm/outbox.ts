import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { ITSM_OUTBOUND_JOB_TYPE, lockOutboundStream, scheduleDelivery } from "@/lib/ticket";

export type OutboundBacklog = { blocked: number; queued: number };

/**
 * Per connection: the ticket streams whose head delivery only an operator can settle, and the events
 * queued behind those heads.
 *
 * A stream is a FIFO per connection and ticket: nothing behind its head is sent before the head has a
 * receipt. A head left `unknown` (the request went out, no answer came back) or `error` with no retry
 * still queued waits for a person, and every later change of that ticket waits with it. The page shows
 * this count so that a stalled sync is visible on the connection, not only as an old row in the event log.
 */
export async function listOutboundBacklog(connectionIds: string[]): Promise<Map<string, OutboundBacklog>> {
  const backlog = new Map<string, OutboundBacklog>();
  if (connectionIds.length === 0) return backlog;
  const rows = await prisma.$queryRaw<{ connectionId: string; blocked: number; queued: number }[]>`
    WITH blocked AS (
      SELECT e."connectionId", e."ticketId" FROM itsm_events e
      WHERE e.direction = 'outbound' AND e."ownerBound" AND e.status IN ('unknown', 'error')
        AND e."ticketId" IS NOT NULL AND e."connectionId" = ANY(${connectionIds}::text[])
        AND NOT EXISTS (
          SELECT 1 FROM jobs j WHERE j.type = ${ITSM_OUTBOUND_JOB_TYPE} AND j.status IN ('PENDING', 'RUNNING')
            AND j.payload->>'eventId' = e.id
        )
    )
    SELECT b."connectionId", count(DISTINCT b."ticketId")::int AS blocked,
      (SELECT count(*)::int FROM itsm_events q
        WHERE q.direction = 'outbound' AND q."ownerBound" AND q.status = 'pending' AND q."connectionId" = b."connectionId"
          AND q."ticketId" IN (SELECT s."ticketId" FROM blocked s WHERE s."connectionId" = b."connectionId")) AS queued
    FROM blocked b GROUP BY b."connectionId"
  `;
  for (const row of rows) backlog.set(row.connectionId, { blocked: row.blocked, queued: row.queued });
  return backlog;
}

/** Of these outbound events, the ones a queued job will still retry by itself. */
export async function eventsWithQueuedDelivery(eventIds: string[], db: Pick<Prisma.TransactionClient, "$queryRaw"> = prisma): Promise<Set<string>> {
  if (eventIds.length === 0) return new Set();
  const rows = await db.$queryRaw<{ eventId: string }[]>`
    SELECT DISTINCT j.payload->>'eventId' AS "eventId" FROM jobs j
    WHERE j.type = ${ITSM_OUTBOUND_JOB_TYPE} AND j.status IN ('PENDING', 'RUNNING')
      AND j.payload->>'eventId' = ANY(${eventIds}::text[])
  `;
  return new Set(rows.map((row) => row.eventId));
}

/** The normal outbox repair pass schedules pending heads without a live job. */
export async function resumePausedDeliveries(tx: Prisma.TransactionClient, connectionId: string, teamId: string | null) {
  await tx.$executeRaw`
    UPDATE itsm_events e SET status = 'pending', "errorMessage" = NULL, payload = e.payload - 'pausedForConnection'
    WHERE e."connectionId" = ${connectionId} AND e."teamId" IS NOT DISTINCT FROM ${teamId}::text
      AND e."ownerBound" AND e.direction = 'outbound' AND e."ticketId" IS NOT NULL
      AND e.status = 'error' AND e.payload->'pausedForConnection' = 'true'::jsonb
      AND NOT EXISTS (
        SELECT 1 FROM itsm_events p WHERE p.id = e.payload->>'predecessor' AND p.status NOT IN ('ok', 'ignored')
      )
  `;
}

/**
 * Repair pending owner-bound outbound outbox heads that have no active
 * PENDING/RUNNING job (e.g. if an older maintenance pass abandoned their job).
 * Serializes per ticket under the stream lock and verifies predecessor completion.
 */
export async function repairStrandedItsmOutboxHeads(limit = 50): Promise<{ repaired: number }> {
  const take = Math.min(Math.max(Math.trunc(limit), 1), 200);
  // Select only true stranded heads (whose predecessor is absent or already
  // terminal ok/ignored) that have no active PENDING/RUNNING outbound job, so
  // queued tail events stuck behind an errored/unknown head can never starve
  // newer unrelated heads out of the repair window.
  const candidates = await prisma.$queryRaw<Array<{ id: string; ticketId: string }>>`
    SELECT e.id, e."ticketId"
    FROM itsm_events e
    WHERE e.direction = 'outbound'
      AND e."ownerBound" = true
      AND e.status = 'pending'
      AND e."ticketId" IS NOT NULL
      AND e."connectionId" IS NOT NULL
      AND (
        e.payload->>'predecessor' IS NULL
        OR NOT EXISTS (
          SELECT 1
          FROM itsm_events p
          WHERE p.id = e.payload->>'predecessor'
            AND p.status NOT IN ('ok', 'ignored')
        )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM jobs j
        WHERE j.type = ${ITSM_OUTBOUND_JOB_TYPE}
          AND j.status IN ('PENDING', 'RUNNING')
          AND j.payload->>'eventId' = e.id
      )
    ORDER BY e."createdAt" ASC, e.id ASC
    LIMIT ${take}
  `;
  let repaired = 0;
  for (const candidate of candidates) {
    if (!candidate.ticketId) continue;
    const didRepair = await prisma.$transaction(async (tx) => {
      await lockOutboundStream(tx, candidate.ticketId!);
      const event = await tx.itsmEvent.findUnique({ where: { id: candidate.id } });
      if (!event || !event.ownerBound || event.direction !== "outbound" || event.status !== "pending") return false;
      const payload = event.payload && typeof event.payload === "object" && !Array.isArray(event.payload)
        ? (event.payload as Prisma.JsonObject)
        : {};
      if (typeof payload.predecessor === "string") {
        const prior = await tx.itsmEvent.findUnique({ where: { id: payload.predecessor }, select: { status: true } });
        if (prior && prior.status !== "ok" && prior.status !== "ignored") return false;
      }
      const existingJob = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM jobs
        WHERE type = ${ITSM_OUTBOUND_JOB_TYPE}
          AND status IN ('PENDING', 'RUNNING')
          AND payload->>'eventId' = ${event.id}
        LIMIT 1
      `;
      if (existingJob.length > 0) return false;
      await scheduleDelivery(tx, event);
      return true;
    });
    if (didRepair) repaired += 1;
  }
  return { repaired };
}
