import { randomUUID } from "node:crypto";
import type { Prisma, Ticket } from "@prisma/client";
import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { ConflictError } from "@/lib/errors";
import { prisma } from "@/lib/db";
import { enqueueJob } from "@/lib/job/service";
import type { ItsmOutboundTicketPayload } from "./types";

export const ITSM_OUTBOUND_JOB_TYPE = "itsm.outbound";
export type TicketSnapshot = ItsmOutboundTicketPayload & { teamId: string | null };

export function readTicketSnapshot(raw: Prisma.JsonValue): TicketSnapshot {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid ITSM outbound job payload");
  const field = (key: string) => {
    const value = raw[key];
    if (typeof value !== "string" || !value.trim()) throw new Error(`Invalid ITSM outbound payload field: ${key}`);
    return value;
  };
  return {
    ticketId: field("ticketId"), eventType: field("eventType"), title: field("title"),
    description: field("description"), status: field("status"), priority: field("priority"),
    category: typeof raw.category === "string" ? raw.category : null,
    ...(typeof raw.commentBody === "string" ? { commentBody: raw.commentBody } : {}),
    teamId: typeof raw.teamId === "string" ? raw.teamId : null,
  };
}

export async function lockOutboundStream(tx: Prisma.TransactionClient, ticketId: string) {
  // A receipt can advance the queue concurrently with a ticket edit appending to it.
  await lockForTransaction(tx, "itsm-outbox", ticketId);
}

function deliveryLabel(event: { id: string; ticketId?: string | null; payload?: Prisma.JsonValue | null }) {
  const snapshot = event.payload && typeof event.payload === "object" && !Array.isArray(event.payload)
    ? (event.payload as Record<string, unknown>).snapshot : null;
  const title = snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)
    ? (snapshot as Record<string, unknown>).title : null;
  return typeof title === "string" && title.trim() ? title.trim().slice(0, 80) : event.ticketId ?? event.id;
}

export async function scheduleDelivery(
  tx: Prisma.TransactionClient,
  event: { id: string; eventType: string; teamId: string | null; ticketId?: string | null; payload?: Prisma.JsonValue | null },
) {
  await enqueueJob({
    type: ITSM_OUTBOUND_JOB_TYPE, title: `ITSM ${event.eventType}: ${deliveryLabel(event)}`,
    payload: { eventId: event.id }, teamId: event.teamId, maxAttempts: 5, priority: 1,
  }, tx);
}

// Called under the stream lock. Each connection owns an independent FIFO. A tail
// is durable, but only the head gets a runnable job. Its receipt schedules the next.
async function appendSnapshot(tx: Prisma.TransactionClient, snapshot: TicketSnapshot, externalId: string, superseded: string[] = []) {
  const connections = await tx.itsmConnection.findMany({
    where: {
      teamId: snapshot.teamId, enabled: true, direction: { in: ["outbound", "bidirectional"] },
      ...(superseded.length ? { id: { notIn: superseded } } : {}),
    },
    select: { id: true },
  });
  for (const connection of connections) {
    const scope = { connectionId: connection.id, ticketId: snapshot.ticketId, teamId: snapshot.teamId, ownerBound: true, direction: "outbound" };
    const existing = await tx.itsmEvent.findUnique({ where: { connectionId_externalId: { connectionId: connection.id, externalId } } });
    // Old receipts are immutable across customers and directions.
    if (existing && (existing.direction !== "outbound" || existing.ticketId !== snapshot.ticketId ||
      (existing.ownerBound && existing.teamId !== snapshot.teamId))) continue;
    if (existing?.status === "ok" || existing?.status === "ignored") continue;
    const [previous] = await tx.$queryRaw<{ id: string; status: string; sequence: number }[]>`
      SELECT e.id, e.status, (e.payload->>'sequence')::float8 AS sequence FROM itsm_events e
      WHERE e."connectionId" = ${connection.id} AND e."ticketId" = ${snapshot.ticketId} AND e.direction = 'outbound'
        AND ((e."ownerBound" AND e."teamId" IS NOT DISTINCT FROM ${snapshot.teamId}) OR
          (NOT e."ownerBound" AND EXISTS (SELECT 1 FROM jobs j WHERE j.id = e."externalId"
            AND j.type = 'itsm.outbound' AND j."teamId" IS NOT DISTINCT FROM ${snapshot.teamId}
            AND (j.payload->'reviewEventIds') ? e.id)))
        AND e.payload ? 'sequence' ORDER BY sequence DESC LIMIT 1
    `;
    const predecessor = previous && previous.status !== "ok" && previous.status !== "ignored" ? previous.id : null;
    const sequence = Math.max(Date.now(), (previous?.sequence ?? 0) + 1);
    if (existing && !existing.ownerBound) {
      await tx.itsmEvent.update({ where: { id: existing.id }, data: {
        payload: { ...(existing.payload as Prisma.JsonObject), sequence, predecessor },
      } });
      continue;
    }
    const payload = { snapshot, sequence, predecessor };
    const event = existing
      ? await tx.itsmEvent.update({ where: { id: existing.id }, data: { payload } })
      : await tx.itsmEvent.create({ data: { ...scope, externalId, eventType: snapshot.eventType, status: "pending", payload } });
    if (!predecessor && event.status !== "unknown") await scheduleDelivery(tx, event);
  }
}

/** Adopt pre-outbox jobs, in their original queue order, before appending new work. */
async function adoptQueuedSnapshots(tx: Prisma.TransactionClient, ticketId: string) {
  const legacy = await tx.$queryRaw<{ id: string; payload: Prisma.JsonValue; createdAt: Date }[]>`
    SELECT id, payload, "createdAt" FROM jobs WHERE type = 'itsm.outbound' AND status IN ('PENDING', 'RUNNING')
      AND payload->>'ticketId' = ${ticketId} AND NOT (payload ? 'adopted') AND NOT (payload ? 'reviewEventIds')
    ORDER BY "createdAt", id
  `;
  for (const job of legacy) {
    let snapshot;
    try {
      snapshot = readTicketSnapshot(job.payload);
    } catch {
      // Its original worker reports the malformed job. Other ticket writes can still commit.
      continue;
    }
    // An older worker could already have delivered a later status while this
    // one was in backoff. Only supersede state at destinations with a receipt.
    const stateOnly = ["ticket.updated", "ticket.status_changed"].includes(snapshot.eventType) && !snapshot.commentBody;
    const newer = stateOnly ? await tx.$queryRaw<{ connectionId: string }[]>`
      SELECT DISTINCT e."connectionId" FROM itsm_events e JOIN jobs j ON j.id = e."externalId"
      WHERE e.direction = 'outbound' AND e."ownerBound" AND e.status = 'ok' AND e."ticketId" = ${ticketId}
        AND e."teamId" IS NOT DISTINCT FROM ${snapshot.teamId} AND e."connectionId" IS NOT NULL
        AND e."eventType" IN ('ticket.updated', 'ticket.status_changed') AND j.type = 'itsm.outbound'
        AND (j."createdAt", j.id) > (${job.createdAt}, ${job.id})
    ` : [];
    const superseded = newer.map((receipt) => receipt.connectionId);
    if (superseded.length) await tx.itsmEvent.updateMany({
      where: { direction: "outbound", ownerBound: true, teamId: snapshot.teamId, ticketId, connectionId: { in: superseded },
        externalId: job.id, status: { in: ["pending", "error", "unknown"] } },
      data: { status: "ignored", payload: { superseded: true, terminalAtMs: Date.now() }, errorMessage: null },
    });
    await appendSnapshot(tx, snapshot, job.id, superseded);
    const unresolved = await tx.itsmEvent.findMany({ where: { externalId: job.id, direction: "outbound",
      ownerBound: false, status: { notIn: ["ok", "ignored"] } }, select: { id: true } });
    const adoption = unresolved.length ? { reviewEventIds: unresolved.map(event => event.id) } : { adopted: true };
    await tx.job.update({ where: { id: job.id }, data: { payload: { ...snapshot, ...adoption } } });
  }
}

/** Platform review binds a legacy failed destination to the verified ticket owner. */
export async function reconcileLegacyDestination(tx: Prisma.TransactionClient, event: {
  id: string; connectionId: string | null; externalId: string | null; ticketId: string | null; payload: Prisma.JsonValue;
}, received: boolean, reviewer: string) {
  if (!event.externalId || !event.ticketId || !event.connectionId) throw new ConflictError();
  await lockOutboundStream(tx, event.ticketId);
  const job = await tx.job.findFirst({ where: { id: event.externalId, type: ITSM_OUTBOUND_JOB_TYPE } });
  const data = job?.payload as Prisma.JsonObject | undefined;
  if (!job || !Array.isArray(data?.reviewEventIds) || !data.reviewEventIds.includes(event.id)) throw new ConflictError();
  const snapshot = readTicketSnapshot(job.payload);
  if (event.ticketId !== snapshot.ticketId ||
      !await tx.ticket.count({ where: { id: snapshot.ticketId, teamId: snapshot.teamId } }) ||
      !await tx.itsmConnection.count({ where: { id: event.connectionId, teamId: snapshot.teamId, enabled: true, direction: { in: ["outbound", "bidirectional"] } } })) throw new ConflictError();
  const position = (event.payload ?? {}) as Prisma.JsonObject;
  if (typeof position.predecessor === "string") {
    const prior = await tx.itsmEvent.findUnique({ where: { id: position.predecessor }, select: { status: true } });
    if (prior && !["ok", "ignored"].includes(prior.status)) throw new ConflictError();
  }
  const bound = await tx.itsmEvent.update({ where: { id: event.id, ownerBound: false }, data: {
    ownerBound: true, teamId: snapshot.teamId, status: received ? "ok" : "pending", errorMessage: null,
    payload: { ...position, snapshot, reconciledBy: reviewer, ...(received ? { terminalAtMs: Date.now() } : {}) },
  } });
  if (!received) await scheduleDelivery(tx, bound);
  const remaining = data.reviewEventIds.filter(id => id !== event.id);
  await tx.job.update({ where: { id: job.id }, data: {
    payload: { ...snapshot, ...(remaining.length ? { reviewEventIds: remaining } : { adopted: true }) },
    ...(!remaining.length && job.status === "FAILED" ? { status: "PENDING", attempts: 0, availableAt: new Date(), completedAt: null, errorMessage: null } : {}),
  } });
  return bound;
}

export function adoptLegacyTicketJobs(ticketId: string, jobId?: string) {
  return prisma.$transaction(async (tx) => {
    await lockOutboundStream(tx, ticketId);
    await adoptQueuedSnapshots(tx, ticketId);
    if (!jobId) return [];
    const current = await tx.job.findUniqueOrThrow({ where: { id: jobId }, select: { payload: true } });
    const review = (current.payload as Prisma.JsonObject).reviewEventIds;
    return Array.isArray(review) ? review : [];
  });
}

export async function enqueueTicketEvent(
  tx: Prisma.TransactionClient, ticket: Pick<Ticket, "id" | "title" | "description" | "status" | "priority" | "category" | "teamId">,
  eventType: string, commentBody?: string,
) {
  const { id: ticketId, title, description, status, priority, category, teamId } = ticket;
  await lockOutboundStream(tx, ticketId);
  await adoptQueuedSnapshots(tx, ticketId);
  await appendSnapshot(tx, {
    ticketId, title, description, status, priority, category, teamId, eventType,
    ...(commentBody === undefined ? {} : { commentBody }),
  }, randomUUID());
}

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
export async function eventsWithQueuedDelivery(eventIds: string[]): Promise<Set<string>> {
  if (eventIds.length === 0) return new Set();
  const rows = await prisma.$queryRaw<{ eventId: string }[]>`
    SELECT DISTINCT j.payload->>'eventId' AS "eventId" FROM jobs j
    WHERE j.type = ${ITSM_OUTBOUND_JOB_TYPE} AND j.status IN ('PENDING', 'RUNNING')
      AND j.payload->>'eventId' = ANY(${eventIds}::text[])
  `;
  return new Set(rows.map((row) => row.eventId));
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
