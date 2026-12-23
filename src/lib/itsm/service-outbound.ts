import { createHash } from "node:crypto";
import type { SessionPayload } from "@/lib/auth/session";
import { lockLiveCustomer, seesAllCustomers } from "@/lib/auth/team-scope";
import { connectionScope, isArchivedItsmTeam } from "./service-connections";
import { prisma } from "@/lib/db";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { createLogger } from "@/lib/logging";
import { eventsWithQueuedDelivery } from "./outbox";
import { ITSM_OUTBOUND_JOB_TYPE, lockOutboundStream, readTicketSnapshot, scheduleDelivery } from "@/lib/ticket";
import type { ItsmEvent, Prisma } from "@prisma/client";

import { assertOutboundReady, deliverOutbound } from "./adapters";
import {
  decryptCredentials,
  resolveRuntimeConfig,
  recordEvent,
  supportsOutbound,
} from "./service-internals";
import type { ItsmEventRecord, ItsmProvider } from "./types";

const logger = createLogger("itsm");

export async function testItsmConnection(
  id: string,
  message?: string,
  session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">,
): Promise<{ ok: boolean; event: ItsmEventRecord; error?: string }> {
  const row = await prisma.itsmConnection.findFirst({
    where: { id, ...connectionScope(session) },
  });
  if (!row || (await isArchivedItsmTeam(row.teamId))) {
    throw new NotFoundError(t("backend.itsm.itsmConnectionNotFound"));
  }
  if (!row.enabled) throw new ValidationError(t("backend.itsm.connectionIsDisabled"));
  if (!supportsOutbound(row.direction)) {
    throw new ValidationError(t("backend.itsm.connectionDoesNotSupportOutboundDelivery"));
  }
  const credentials = decryptCredentials(row.credentialsEnc);
  const config = resolveRuntimeConfig(row.config, credentials);
  assertOutboundReady(row.provider as ItsmProvider, config, credentials);
  const payload = {
    ticketId: "test",
    title: "ITSM connectivity test",
    description: message?.trim() || "VControlHub ITSM outbound test ping",
    status: "OPEN",
    priority: "NORMAL",
    eventType: "connection.test",
  };
  const delivery = await deliverOutbound({
    provider: row.provider as ItsmProvider,
    config,
    credentials,
    payload,
  });
  const event = await recordEvent({
    connectionId: row.id,
    teamId: row.teamId,
    direction: "outbound",
    eventType: "connection.test",
    ticketId: null,
    status: delivery.outcomeUnknown ? "unknown" : delivery.ok ? "ok" : "error",
    payload: {
      message: payload.description,
      statusCode: delivery.statusCode ?? null,
      responseBody: delivery.responseBody ?? null,
    },
    errorMessage: delivery.ok ? null : delivery.error ?? "delivery failed",
  });
  const claimed = await prisma.itsmConnection.updateMany({
    where: { id: row.id, ...connectionScope(session), teamId: row.teamId },
    data: {
      lastOutboundAt: new Date(),
      lastError: delivery.ok ? null : delivery.error ?? "delivery failed",
    },
  });
  if (claimed.count === 0) throw new NotFoundError(t("backend.itsm.itsmConnectionNotFound"));
  return { ok: delivery.ok, event, error: delivery.ok ? undefined : delivery.error };
}

async function advanceStream(tx: Prisma.TransactionClient, event: ItsmEvent) {
  const next = await tx.itsmEvent.findFirst({ where: {
    ticketId: event.ticketId, connectionId: event.connectionId, teamId: event.teamId,
    ownerBound: true, direction: "outbound", status: { in: ["pending", "error"] },
    payload: { path: ["predecessor"], equals: event.id },
  } });
  if (next) await scheduleDelivery(tx, next);
}

async function predecessorComplete(db: Prisma.TransactionClient, payload: Prisma.JsonObject) {
  if (typeof payload.predecessor !== "string") return true;
  const prior = await db.itsmEvent.findUnique({ where: { id: payload.predecessor }, select: { status: true } });
  // Retention only removes terminal receipts.
  return !prior || prior.status === "ok" || prior.status === "ignored";
}

async function withDeliveryLock<T>(id: string, work: () => Promise<T>, timeoutMs?: number) {
  const release = await acquireAdvisoryLock("itsm-delivery", id, timeoutMs ? { timeoutMs } : undefined);
  try {
    return await work();
  } finally {
    await release();
  }
}

/** `unanswered`: it was sent and may have arrived, and this receiver would take a second one for another message. */
type Delivered = { sent: number; failed: number; unanswered?: true };

export function deliverQueuedEvent(id: string, options?: { signal?: AbortSignal }): Promise<Delivered> {
  options?.signal?.throwIfAborted();
  return withDeliveryLock(id, () => {
    options?.signal?.throwIfAborted();
    return deliverReservedEvent(id, options?.signal);
  });
}

/** Reserve a delivery before any network I/O. A process death after this point
 * leaves a visible unknown receipt. A receiver without an idempotency contract
 * must be reconciled before its next event can run. */
async function deliverReservedEvent(id: string, signal?: AbortSignal): Promise<Delivered> {
  signal?.throwIfAborted();
  const event = await prisma.itsmEvent.findUniqueOrThrow({ where: { id } });
  if (!event.ownerBound || event.direction !== "outbound" || !event.ticketId || !event.externalId) throw new Error("Invalid ITSM outbox event");
  if (event.status === "ok" || event.status === "ignored") return { sent: Number(event.status === "ok"), failed: 0 };
  const payload = event.payload as Prisma.JsonObject;
  if (!await predecessorComplete(prisma, payload)) return { sent: 0, failed: 1 };
  const snapshot = readTicketSnapshot(payload.snapshot ?? null);
  if (snapshot.teamId !== event.teamId || snapshot.ticketId !== event.ticketId) throw new Error("Invalid ITSM event owner");
  const row = event.connectionId ? await prisma.itsmConnection.findFirst({
    where: { id: event.connectionId, teamId: event.teamId },
  }) : null;
  const live = !event.teamId || await prisma.team.findFirst({ where: { id: event.teamId, deletedAt: null }, select: { id: true } });
  const finish = async (status: string, errorMessage: string | null, receipt: Prisma.InputJsonObject = {}) => {
    await prisma.$transaction(async (tx) => {
      await lockOutboundStream(tx, snapshot.ticketId);
      const terminal = status === "ok" || status === "ignored";
      const updated = await tx.itsmEvent.updateMany({
        where: { id, status: { notIn: ["ok", "ignored"] } },
        data: { status, errorMessage, payload: { ...payload, ...receipt, ...(terminal ? { terminalAtMs: Date.now() } : {}) } },
      });
      if (!updated.count) return;
      if (row && live) await tx.itsmConnection.updateMany({
        where: { id: row.id, teamId: event.teamId }, data: { lastOutboundAt: new Date(), lastError: errorMessage },
      });
      if (terminal) await advanceStream(tx, event);
    });
  };
  if (!row || !live) {
    await finish("ignored", t("backend.itsm.connectionIsDisabled"));
    return { sent: 0, failed: 0 };
  }
  if (!row.enabled || !supportsOutbound(row.direction)) {
    if (event.status === "unknown") return { sent: 0, failed: 1 };
    const errorMessage = t("backend.itsm.connectionIsDisabled");
    await prisma.$transaction(async tx => {
      await lockOutboundStream(tx, snapshot.ticketId);
      // Serialize the pause with re-enabling this connection. A concurrent enable
      // that already won the lock leaves the event available to its normal retry.
      const [paused] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM itsm_connections
        WHERE id = ${row.id} AND "teamId" IS NOT DISTINCT FROM ${event.teamId}::text
          AND (NOT enabled OR direction = 'inbound') FOR SHARE`;
      if (paused) await tx.itsmEvent.updateMany({
        where: { id, status: event.status },
        data: { status: "error", errorMessage, payload: { ...payload, pausedForConnection: true } },
      });
    });
    return { sent: 0, failed: 1 };
  }
  let config;
  let credentials;
  let idempotencyScope: string | null;
  try {
    credentials = decryptCredentials(row.credentialsEnc);
    config = resolveRuntimeConfig(row.config, credentials);
    // A changed URL, credential, or receiver contract cannot deduplicate an earlier send.
    idempotencyScope = row.provider === "generic_webhook" && config.idempotentDelivery === true
      ? createHash("sha256").update(JSON.stringify([config.webhookUrl, config.headers, row.credentialsEnc])).digest("hex")
      : null;
    if (event.status === "unknown" && (!idempotencyScope || payload.idempotencyScope !== idempotencyScope)) return { sent: 0, failed: 1, unanswered: true };
    assertOutboundReady(row.provider as ItsmProvider, config, credentials);
  } catch (error) {
    await finish(event.status === "unknown" ? "unknown" : "error", error instanceof Error ? error.message : "Invalid connection configuration");
    return { sent: 0, failed: 1 };
  }
  signal?.throwIfAborted();
  const reserved = await prisma.itsmEvent.updateMany({
    where: { id, status: { in: idempotencyScope ? ["pending", "error", "unknown"] : ["pending", "error"] } },
    data: { status: "unknown", payload: { ...payload, idempotencyScope }, errorMessage: null },
  });
  if (!reserved.count) return { sent: 0, failed: 1 };
  // Once reserved and handed to deliverOutbound, always persist the receipt in `finish(...)`.
  const delivery = await deliverOutbound({
    provider: row.provider as ItsmProvider, config, credentials,
    payload: { ...snapshot, eventId: event.externalId, occurredAt: event.createdAt.toISOString() },
  });
  // A rejected retry does not settle a previous attempt whose response was lost.
  const status = delivery.ok ? "ok" : delivery.outcomeUnknown || event.status === "unknown" ? "unknown" : "error";
  await finish(status, delivery.error ?? null, { idempotencyScope, statusCode: delivery.statusCode ?? null, responseBody: delivery.responseBody ?? null });
  logger.info("ticket event delivery", { id, status, connectionId: row.id });
  return { sent: Number(delivery.ok), failed: Number(!delivery.ok), ...(status === "unknown" && !idempotencyScope && { unanswered: true }) };
}

/** An operator checked the stable event ID with the receiver. Serialize that
 * decision with sends, then resume the same stream in the receipt transaction.
 *
 * `received` settles the event without sending it again, `!received` queues it once more. Both are open
 * for a failed (`error`) delivery as for an ambiguous (`unknown`) one: a receiver that keeps refusing an
 * event otherwise held every later change of that ticket behind it, with "send again" the only answer. */
export async function reconcileDelivery(session: SessionPayload, id: string, received: boolean) {
  const owner = seesAllCustomers(session) ? {} : {
    teamId: session.currentTeamId,
    ...(!session.currentTeamId ? { connection: { createdById: session.userId, teamId: null } } : {}),
  };
  // Only an owner-bound delivery has a customer who decides about it; older receipts are history.
  const where = { id, ...owner, ownerBound: true, direction: "outbound" as const };
  // Verify event existence and caller ownership before consuming an advisory-lock connection.
  const precheck = await prisma.itsmEvent.findFirst({ where, select: { id: true, teamId: true } });
  if (!precheck || (await isArchivedItsmTeam(precheck.teamId))) throw new NotFoundError();
  return withDeliveryLock(id, () => prisma.$transaction(async (tx) => {
    const event = await tx.itsmEvent.findFirst({ where });
    if (!event) throw new NotFoundError();
    if (event.teamId) await lockLiveCustomer(tx, event.teamId);
    const payload = event.payload as Prisma.JsonObject;
    const canReconcile = event.status === "unknown" || event.status === "error";
    if (!canReconcile || !event.ticketId || !payload.snapshot) throw new ConflictError();
    await lockOutboundStream(tx, event.ticketId);
    if (!await predecessorComplete(tx, payload)) throw new ConflictError();
    if (!received && (!event.connectionId || !await tx.itsmConnection.count({
      where: { id: event.connectionId, teamId: event.teamId, enabled: true, direction: { in: ["outbound", "bidirectional"] } },
    }))) throw new ConflictError(t("backend.itsm.connectionIsDisabled"));
    const updated = await tx.itsmEvent.update({ where: { id }, data: {
      status: received ? "ok" : "pending", errorMessage: null,
      payload: { ...payload, reconciledBy: session.userId, reconciledAt: new Date().toISOString(), ...(received ? { terminalAtMs: Date.now() } : {}) },
    } });
    if (received) await advanceStream(tx, updated);
    // The try that is queued may be half an hour away: somebody is waiting for it now.
    else if ((await eventsWithQueuedDelivery([id], tx)).has(id)) await tx.$executeRaw`UPDATE jobs SET "availableAt" = now() AT TIME ZONE 'UTC'
      WHERE type = ${ITSM_OUTBOUND_JOB_TYPE} AND status = 'PENDING' AND payload->>'eventId' = ${id}`;
    else await scheduleDelivery(tx, updated);
    return { id, status: updated.status };
  }), 5_000);
}
