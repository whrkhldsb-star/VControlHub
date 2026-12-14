import type { ItsmConnection, Prisma } from "@prisma/client";
import { lockLiveCustomer } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { serverUiT as browserT } from "@/lib/i18n/ui-catalogs.server";
import { currentCopyLocale } from "@/lib/i18n/api-copy";
import { createLogger } from "@/lib/logging";
import { addTicketComment, createTicket, lockTicket, normalizeTicketPriority, updateTicketStatus } from "@/lib/ticket";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import type { normalizeInboundTicket } from "./adapters";
import { parseConfig, recordEvent, toEventRecord } from "./service-internals";
import type { ItsmEventRecord } from "./types";

const logger = createLogger("itsm");

function normalizeStatus(raw: string | null): string | null {
  if (!raw) return null;
  const upper = raw.trim().toUpperCase().replace(/[\s-]+/g, "_");
  const map: Record<string, string> = {
    OPEN: "OPEN",
    IN_PROGRESS: "IN_PROGRESS",
    INPROGRESS: "IN_PROGRESS",
    RESOLVED: "RESOLVED",
    CLOSED: "CLOSED",
    CLOSE: "CLOSED",
  };
  return map[upper] ?? null;
}

function inboundPriority(value: string | null, defaultPriority?: string) {
  for (const candidate of [value, defaultPriority]) {
    const priority = normalizeTicketPriority(candidate?.trim());
    if (priority && ["LOW", "NORMAL", "HIGH", "URGENT"].includes(priority)) return priority;
  }
  return "NORMAL";
}

type InboundClaim = {
  id: string;
};

/**
 * Claim the (connection, externalId) event row before doing anything. A row
 * that finished (ok/ignored) is a genuine duplicate. A row left in error or
 * pending by an earlier attempt is reused — the unique (connectionId,
 * externalId) index allows one row — so the sender's retry is processed
 * instead of being answered with the old failure forever.
 */
async function claimInboundEvent(
  connectionId: string,
  teamId: string | null,
  externalId: string | null,
  eventType: string,
  // compat(remove by 2027-03-31): receipts stored under short sender IDs before long ones were digested keep deduplicating.
  legacyId?: string,
  truncated?: boolean,
): Promise<{ done: ItsmEventRecord } | { done: null; claim: InboundClaim }> {
  // Events without a sender ID get their own row and applied marker on every delivery.
  let existing = externalId ? await prisma.itsmEvent.findFirst({
    where: { connectionId, externalId },
    orderBy: { createdAt: "desc" },
  }) : null;
  if (legacyId) {
    const legacy = await prisma.itsmEvent.findFirst({ where: { connectionId, externalId: legacyId } });
    if (legacy) {
      // A truncated prefix (or something that also looks like a modern digest)
      // cannot establish the sender identity. Preserve the quarantined receipt.
      if (existing || truncated || /^sha256:[a-f0-9]{64}$/.test(legacyId) || !legacy.ownerBound ||
          legacy.teamId !== teamId || legacy.direction !== "inbound") throw new ConflictError();
      existing = await prisma.itsmEvent.update({ where: { id: legacy.id, externalId: legacyId, teamId, ownerBound: true }, data: { externalId } });
    }
  }
  if (existing && (!existing.ownerBound || existing.teamId !== teamId || existing.direction !== "inbound")) throw new ConflictError();
  if (existing && (existing.status === "ok" || existing.status === "ignored")) {
    return { done: toEventRecord(existing) };
  }
  if (existing) {
    const claim = { id: existing.id };
    return { done: null, claim };
  }
  const row = await prisma.itsmEvent.create({
    data: { connectionId, teamId, ownerBound: true, direction: "inbound", eventType, status: "pending", externalId, payload: { sourceConnectionId: connectionId } },
  });
  const claim: InboundClaim = { id: row.id };
  return { done: null, claim };
}

type Delivery = {
  row: ItsmConnection;
  normalized: ReturnType<typeof normalizeInboundTicket>;
  systemUserId: string;
};

async function applyTicketEvent(
  tx: Prisma.TransactionClient, { row, normalized, systemUserId }: Delivery,
  config: ReturnType<typeof parseConfig>, receipt: ItsmEventRecord,
) {
  const status = normalizeStatus(normalized.status);
  const eventType = normalized.eventType;
  let ticketId = normalized.ticketId;
  let action = "ignored";
  if (receipt.payload.applied === true) {
    // The side effect already happened on an earlier attempt that then
    // failed to record its outcome: finish the bookkeeping, never repeat it.
    action = typeof receipt.payload.action === "string" ? receipt.payload.action : "acknowledged";
    ticketId = receipt.ticketId;
  } else if (normalized.invalidStatus || (normalized.status && !status)) {
    throw new ValidationError(t("backend.ticket.ticketStatusIsInvalid"));
  } else if (
    (!ticketId || (eventType.includes("create") && !normalized.commentBody)) &&
    config.createOnInbound !== false &&
    normalized.title
  ) {
    const title = normalized.title;
    const created = await createTicket({
      title,
      description: normalized.description || title,
      priority: inboundPriority(normalized.priority, config.defaultPriority),
      category: normalized.category ?? config.defaultCategory,
      createdBy: systemUserId,
      skipItsmFanOut: true,
      session: row.teamId ? { currentTeamId: row.teamId } : undefined,
      db: tx,
    });
    if (normalized.commentBody) await addTicketComment({
      ticketId: created.id, authorId: systemUserId, body: `[ITSM inbound] ${normalized.commentBody}`, skipItsmFanOut: true, db: tx,
    });
    if (status && status !== created.status) await updateTicketStatus({ id: created.id, status, skipItsmFanOut: true, db: tx });
    ticketId = created.id;
    action = "create";
  } else if (ticketId && (normalized.commentBody || status)) {
    const targetId = ticketId;
    await lockTicket(tx, targetId);
    const target = await tx.ticket.findFirst({
      where: { id: targetId, teamId: row.teamId },
      select: { id: true, status: true },
    });
    if (!target) {
      throw new NotFoundError(t("backend.itsm.ticketNotFoundForThisConnectionTeam"));
    }
    let appliedAction = normalized.commentBody ? "comment" : "acknowledged";
    if (normalized.commentBody) {
      await addTicketComment({
        ticketId: targetId, authorId: systemUserId, body: `[ITSM inbound] ${normalized.commentBody}`,
        skipItsmFanOut: true, db: tx,
      });
    }
    // Comment notifications can repeat the ticket's current status.
    if (status && status !== target.status) {
      await updateTicketStatus({ id: targetId, status, skipItsmFanOut: true, db: tx });
      appliedAction = normalized.commentBody ? "comment_status_update" : "status_update";
    }
    action = appliedAction;
  } else if (ticketId) {
    const target = await tx.ticket.findFirst({
      where: { id: ticketId, teamId: row.teamId },
      select: { id: true },
    });
    if (!target) {
      throw new NotFoundError(t("backend.itsm.ticketNotFoundForThisConnectionTeam"));
    }
    action = "acknowledged";
  } else {
    action = "ignored_no_ticket";
  }
  return { action, ticketId };
}

function commitDelivery(delivery: Delivery, claim: InboundClaim) {
  const { row, normalized } = delivery;
  return prisma.$transaction(async tx => {
    if (row.teamId) await lockLiveCustomer(tx, row.teamId);
    // Keep the verified credential/owner binding stable through every side effect.
    const [connection] = await tx.$queryRaw<{ config: typeof row.config }[]>`SELECT config FROM itsm_connections
      WHERE id = ${row.id} AND enabled AND direction = ${row.direction} AND provider = ${row.provider}
      AND "teamId" IS NOT DISTINCT FROM ${row.teamId} AND "credentialsEnc" IS NOT DISTINCT FROM ${row.credentialsEnc} FOR SHARE`;
    if (!connection) throw new ConflictError(browserT("backend.itsm.connectionChanged", currentCopyLocale()));
    const config = parseConfig(connection.config);
    await tx.$queryRaw`SELECT id FROM itsm_events WHERE id = ${claim.id} FOR UPDATE`;
    const locked = await tx.itsmEvent.findFirst({ where: { id: claim.id, connectionId: row.id, teamId: row.teamId, ownerBound: true } });
    if (!locked) throw new ConflictError();
    const receipt = toEventRecord(locked);
    if (receipt.status === "ok" || receipt.status === "ignored") return receipt;
    const { action, ticketId } = await applyTicketEvent(tx, delivery, config, receipt);
    const finalStatus = action.startsWith("ignored") ? "ignored" : "ok";
    const finalPayload = { terminalAtMs: Date.now(), action, title: normalized.title, status: normalized.status, applied: !action.startsWith("ignored"), sourceConnectionId: row.id };
    return toEventRecord(await tx.itsmEvent.update({
      where: { id: claim.id },
      data: { status: finalStatus, ticketId, payload: finalPayload, errorMessage: null },
    }));
  });
}

export async function deliverInboundEvent(delivery: Delivery) {
  const { row, normalized } = delivery;
  const { eventType, ticketId } = normalized;
  const releaseIdempotencyLock = normalized.externalId
    ? await acquireAdvisoryLock("itsm-inbound", `${row.id}:${normalized.externalId}`)
    : async () => undefined;
  let claim: InboundClaim | null = null;
  try {
    const claimed = await claimInboundEvent(row.id, row.teamId, normalized.externalId, eventType, normalized.legacyId, normalized.truncated);
    if (claimed.done) {
      const event = claimed.done;
      const previousAction = typeof event.payload.action === "string"
        ? event.payload.action
        : "duplicate";
      return { event, ticketId: event.ticketId, action: previousAction };
    }
    claim = claimed.claim;

    const event = await commitDelivery(delivery, claim);
    await prisma.itsmConnection.updateMany({
      where: { id: row.id, teamId: row.teamId, credentialsEnc: row.credentialsEnc, direction: row.direction, enabled: true },
      data: { lastInboundAt: new Date(), lastError: null },
    });
    return { event, ticketId: event.ticketId, action: typeof event.payload.action === "string" ? event.payload.action : "ignored" };
  } catch (err) {
    const message = err instanceof Error ? err.message : "inbound processing failed";
    if (claim) {
      // Keep the claim row (and any applied marker) so the sender's retry is
      // processed — and does not repeat a side effect that already happened.
      await prisma.itsmEvent.updateMany({
        where: { id: claim.id, status: { in: ["pending", "error"] } },
        data: { status: "error", errorMessage: message.slice(0, 2000) },
      }).catch((recordError) => logger.error("failed to record inbound event failure", recordError, { connectionId: row.id }));
    } else if (!(err instanceof ConflictError)) {
      await recordEvent({
        connectionId: row.id,
        teamId: row.teamId,
        direction: "inbound",
        eventType,
        ticketId,
        status: "error",
        externalId: normalized.externalId,
        payload: { action: "error" },
        errorMessage: message,
      });
    }
    await prisma.itsmConnection.updateMany({
      where: { id: row.id, teamId: row.teamId, credentialsEnc: row.credentialsEnc, direction: row.direction, enabled: true },
      data: { lastInboundAt: new Date(), lastError: message },
    });
    logger.error("inbound webhook processing failed", err, {
      connectionId: row.id,
      eventType,
    });
    throw err instanceof Error ? err : new Error(message);
  } finally {
    await releaseIdempotencyLock();
  }
}
