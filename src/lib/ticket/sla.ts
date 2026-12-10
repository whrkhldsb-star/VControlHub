/** FEAT-P1-1: ticket SLA calculation, filtering and escalation. */
import { enqueueTicketEvent } from "@/lib/itsm/outbox";
import { projectTicketLinks } from "./visible-links";
import { prisma } from "@/lib/db";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { liveCustomerRowsWhere, teamWhere } from "@/lib/auth/team-scope";
import type { RoleKey } from "@/lib/auth/rbac";
import { createLogger } from "@/lib/logging";
import { announceStoredNotifications, notificationContentData, STORED_NOTIFICATION_SELECT, type StoredNotification } from "@/lib/notification/service";
import { permissionHoldersWhere } from "@/lib/auth/permission-holders";
import { SLA_WARNING_MS, ticketQueryClauses } from "./query";

const logger = createLogger("ticket-sla");

type TicketSession = { userId: string; roles: RoleKey[]; currentTeamId: string | null };

export const SLA_DURATIONS_MS: Record<string, number> = {
  URGENT: 2 * 60 * 60 * 1000,
  HIGH: 8 * 60 * 60 * 1000,
  NORMAL: 24 * 60 * 60 * 1000,
  LOW: 72 * 60 * 60 * 1000,
};

const ESCALATION_CHAIN: Record<string, string> = {
  LOW: "NORMAL",
  NORMAL: "HIGH",
  HIGH: "URGENT",
  URGENT: "URGENT",
};

export function computeSlaDueAt(createdAt: Date, priority: string): Date {
  const duration = SLA_DURATIONS_MS[priority] ?? SLA_DURATIONS_MS.NORMAL ?? 24 * 60 * 60 * 1000;
  return new Date(createdAt.getTime() + duration);
}

function isTerminalStatus(status: string) {
  return status === "CLOSED" || status === "RESOLVED";
}

/**
 * The SLA fields to rewrite when a ticket is reopened or given another priority.
 *
 * The new deadline runs from `now`, the moment of that decision. Counted from the ticket's creation, a
 * ticket reopened a week after it was closed, or raised to URGENT a day after it was filed, was past its
 * deadline the instant it was saved: the next SLA sweep escalated it another priority step and notified
 * every ticket manager about a breach nobody had been given time to prevent.
 */
export function ticketSlaUpdate(
  current: { status: string; priority: string },
  change: { status?: string; priority?: string },
  now: Date = new Date(),
) {
  if (isTerminalStatus(change.status ?? current.status)) return {};
  if ((change.priority === undefined || change.priority === current.priority) && !isTerminalStatus(current.status)) return {};
  return {
    slaDueAt: computeSlaDueAt(now, change.priority ?? current.priority),
    escalatedAt: null,
    escalatedTo: null,
  };
}

export function isSlaBreached(ticket: { slaDueAt: Date | null; status: string }, now = new Date()): boolean {
  if (!ticket.slaDueAt || isTerminalStatus(ticket.status)) return false;
  return ticket.slaDueAt.getTime() < now.getTime();
}

/** An active ticket is in "warning" for the last hour before its SLA is due. */

export function getSlaStatus(ticket: { slaDueAt: Date | null; status: string }, now = new Date()): "ok" | "warning" | "breached" | "none" {
  if (!ticket.slaDueAt || isTerminalStatus(ticket.status)) return "none";
  const remaining = ticket.slaDueAt.getTime() - now.getTime();
  if (remaining < 0) return "breached";
  if (remaining < SLA_WARNING_MS) return "warning";
  return "ok";
}

/**
 * Escalate overdue active tickets. A conditional update inside a transaction
 * acts as the cross-process CAS, so overlapping workers cannot double-escalate.
 * Notifications are limited to ticket managers who belong to the ticket team.
 */
export async function escalateBreachedTickets(input: { teamId?: string | null; signal?: AbortSignal } = {}): Promise<number> {
  input.signal?.throwIfAborted();
  const now = new Date();
  const retryBefore = new Date(now.getTime() - 60 * 60 * 1000);
  const breached = await prisma.ticket.findMany({
    where: {
      // The fleet-wide pass skips a deleted customer's tickets: they were
      // re-escalated every hour, notifying its ticket managers. (AND: the
      // live-customer filter is an OR, and so is the retry condition below.)
      AND: [liveCustomerRowsWhere()],
      ...(input.teamId !== undefined ? { teamId: input.teamId } : {}),
      slaDueAt: { lt: now },
      status: { in: ["OPEN", "IN_PROGRESS"] },
      OR: [{ escalatedAt: null }, { escalatedAt: { lt: retryBefore } }],
    },
    select: {
      id: true,
      teamId: true,
      status: true,
      priority: true,
      assigneeId: true,
      title: true,
      slaDueAt: true,
      escalatedAt: true,
    },
    take: 100,
  });

  let escalated = 0;
  const failedTicketIds: string[] = [];
  for (const ticket of breached) {
    input.signal?.throwIfAborted();
    const newPriority = ESCALATION_CHAIN[ticket.priority] ?? "HIGH";
    // Already at the top of the chain (URGENT→URGENT): still stamp escalatedAt so the
    // hourly re-sweep does not re-notify managers, but do not write a no-op escalation row.
    const priorityChanges = newPriority !== ticket.priority;
    try {
      // Announced to the managers' open pages once the transaction has committed.
      const notices: StoredNotification[] = [];
      const didEscalate = await prisma.$transaction(async (tx) => {
        if (ticket.teamId) {
          const live = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM teams WHERE id = ${ticket.teamId} AND "deletedAt" IS NULL FOR SHARE`;
          if (!live.length) return false;
        }
        const [claimed] = await tx.ticket.updateManyAndReturn({
          where: {
            id: ticket.id,
            teamId: ticket.teamId, assigneeId: ticket.assigneeId,
            AND: [liveCustomerRowsWhere()],
            status: ticket.status,
            priority: ticket.priority,
            slaDueAt: { lt: now },
            ...(ticket.escalatedAt ? { escalatedAt: ticket.escalatedAt } : { escalatedAt: null }),
          },
          data: {
            ...(priorityChanges ? { priority: newPriority } : {}),
            escalatedAt: now,
            escalatedTo: ticket.assigneeId,
          },
        });
        if (!claimed) return false;

        if (priorityChanges) {
          await enqueueTicketEvent(tx, claimed, "ticket.updated");
          await tx.ticketEscalation.create({
            data: {
              ticketId: ticket.id,
              fromStatus: ticket.status,
              toStatus: ticket.status,
              fromPriority: ticket.priority,
              toPriority: newPriority,
              fromAssignee: claimed.assigneeId,
              toAssignee: claimed.assigneeId,
              reason: `SLA breach: due ${claimed.slaDueAt?.toISOString()}`,
            },
          });

          for (let after: string | undefined; ;) {
            const managers = await tx.user.findMany({
              where: { ...(after ? { id: { gt: after } } : {}), status: { not: "DISABLED" }, ...permissionHoldersWhere("ticket:manage", ticket.teamId) },
              select: { id: true },
              orderBy: { id: "asc" },
              take: 1000,
            });
            if (!managers.length) break;
            notices.push(...await tx.notification.createManyAndReturn({
              select: STORED_NOTIFICATION_SELECT,
              data: managers.map((manager) => ({
                userId: manager.id,
                teamId: ticket.teamId,
                ...notificationContentData({
                  notice: {
                    code: "ticketSlaEscalated",
                    params: {
                      title: claimed.title,
                      fromKey: `ticketsDetail.priority.${ticket.priority}`,
                      toKey: `ticketsDetail.priority.${newPriority}`,
                    },
                  },
                }),
                type: "ticket_escalation",
                actionUrl: `/tickets/${ticket.id}`,
              })),
            }));
            if (managers.length < 1000) break;
            after = managers[managers.length - 1]!.id;
          }
        }
        return true;
      });

      if (didEscalate) {
        // One insert for all managers reaches no page by itself: without this
        // there was no toast, and the badge kept its number until a reload.
        if (notices.length > 0) await announceStoredNotifications(notices).catch(() => undefined);
        if (priorityChanges) {
          escalated += 1;
          logger.info("Ticket SLA escalated", { ticketId: ticket.id, fromPriority: ticket.priority, toPriority: newPriority });
        } else {
          logger.debug("Ticket SLA already at max priority; marked escalatedAt without re-notify", {
            ticketId: ticket.id,
            priority: ticket.priority,
          });
        }
      }
    } catch (error) {
      failedTicketIds.push(ticket.id);
      logger.error("Failed to escalate ticket", error instanceof Error ? error : undefined, { ticketId: ticket.id });
    }
  }

  const context = { breached: breached.length, escalated };
  if (breached.length > 0) logger.info("SLA escalation sweep complete", context);
  else logger.debug("SLA escalation sweep complete", context);
  if (failedTicketIds.length > 0) {
    throw new Error(`Failed to escalate ${failedTicketIds.length} of ${breached.length} ticket(s): ${failedTicketIds.join(", ")}`);
  }
  return escalated;
}

function ticketVisibilityWhere(session: TicketSession): Record<string, unknown> {
  if (sessionHasPermission(session, "ticket:manage")) return teamWhere(session);
  return {
    AND: [
      teamWhere(session),
      { OR: [{ createdBy: session.userId }, { assigneeId: session.userId }] },
    ],
  };
}

export async function listTicketsAdvanced(input: {
  session: TicketSession;
  status?: string;
  priority?: string;
  category?: string;
  assigneeId?: string;
  slaStatus?: "ok" | "warning" | "breached" | "none";
  search?: string;
}) {
  const clauses = [ticketVisibilityWhere(input.session), ...ticketQueryClauses(input, new Date())];

  const tickets = await prisma.ticket.findMany({
    where: { AND: clauses },
    include: {
      creator: { select: { id: true, username: true, displayName: true } },
      assignee: { select: { id: true, username: true, displayName: true } },
      comments: { select: { id: true, body: true, createdAt: true }, orderBy: { createdAt: "desc" }, take: 1 },
    },
    orderBy: { updatedAt: "desc" },
    take: 200,
  });

  return projectTicketLinks(tickets, input.session);
}

/** Per board column: open work in full (up to the first), finished work as recent history. */
const KANBAN_ACTIVE_LIMIT = 1000;
const KANBAN_DONE_LIMIT = 200;

/**
 * The board's columns, each read on its own. One "latest 200 of all statuses"
 * read let recently closed tickets push older open or in-progress ones off
 * the board altogether.
 */
export async function getTicketKanban(input: { session: TicketSession }) {
  const select = {
    id: true,
    title: true,
    status: true,
    priority: true,
    category: true,
    slaDueAt: true,
    escalatedAt: true,
    assigneeId: true,
    assignee: { select: { id: true, username: true, displayName: true } },
    updatedAt: true,
  } as const;
  const visible = ticketVisibilityWhere(input.session);
  const column = (status: string, take: number) => prisma.ticket.findMany({
    where: { AND: [visible, { status }] },
    select,
    orderBy: { updatedAt: "desc" },
    take,
  });
  const [open, inProgress, resolved, closed] = await Promise.all([
    column("OPEN", KANBAN_ACTIVE_LIMIT),
    column("IN_PROGRESS", KANBAN_ACTIVE_LIMIT),
    column("RESOLVED", KANBAN_DONE_LIMIT),
    column("CLOSED", KANBAN_DONE_LIMIT),
  ]);
  return { OPEN: open, IN_PROGRESS: inProgress, RESOLVED: resolved, CLOSED: closed };
}
