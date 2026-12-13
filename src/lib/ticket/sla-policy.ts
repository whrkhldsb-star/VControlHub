/** How long each priority has before its SLA is due. */
export const SLA_DURATIONS_MS: Record<string, number> = {
  URGENT: 2 * 60 * 60 * 1000,
  HIGH: 8 * 60 * 60 * 1000,
  NORMAL: 24 * 60 * 60 * 1000,
  LOW: 72 * 60 * 60 * 1000,
};

export function computeSlaDueAt(createdAt: Date, priority: string): Date {
  const duration = SLA_DURATIONS_MS[priority] ?? SLA_DURATIONS_MS.NORMAL ?? 24 * 60 * 60 * 1000;
  return new Date(createdAt.getTime() + duration);
}

/** Resolved and closed tickets have no running SLA. */
export function isTerminalTicketStatus(status: string) {
  return status === "CLOSED" || status === "RESOLVED";
}

export type SlaStatus = "ok" | "warning" | "breached" | "none";

/** Below this much time left an open ticket's SLA is a warning. */
export const SLA_WARNING_MS = 60 * 60 * 1000;

/**
 * An active ticket is in "warning" for the last hour before its SLA is due. The ticket list judges its cards in
 * the browser with this same function, from the ISO string the server sent.
 */
export function getSlaStatus(ticket: { slaDueAt: Date | string | null; status: string }, now: Date | number = new Date()): SlaStatus {
  if (!ticket.slaDueAt || isTerminalTicketStatus(ticket.status)) return "none";
  const remaining = new Date(ticket.slaDueAt).getTime() - new Date(now).getTime();
  if (remaining < 0) return "breached";
  if (remaining < SLA_WARNING_MS) return "warning";
  return "ok";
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
  if (isTerminalTicketStatus(change.status ?? current.status)) return {};
  if ((change.priority === undefined || change.priority === current.priority) && !isTerminalTicketStatus(current.status)) return {};
  return {
    slaDueAt: computeSlaDueAt(now, change.priority ?? current.priority),
    escalatedAt: null,
    escalatedTo: null,
  };
}
