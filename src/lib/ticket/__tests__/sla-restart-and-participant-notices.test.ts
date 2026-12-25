import { beforeEach, describe, expect, it, vi } from "vitest";
import * as notificationCopy from "@/lib/i18n/dictionaries/notification-messages";
import * as ticketCopy from "@/lib/i18n/dictionaries/tickets-detail";
import { localizeNotification, type NotificationMessageCode } from "@/lib/notification/message";
import { ticketNoticeRecipients } from "@/lib/ticket/notify";
import { SLA_DURATIONS_MS, ticketSlaUpdate } from "@/lib/ticket/sla-policy";

const { db, outbox, guard, audit } = vi.hoisted(() => {
  const fn = () => vi.fn();
  return {
    db: {
      $queryRaw: fn(), $executeRaw: fn(), $transaction: fn(),
      alertRule: { findFirst: fn(), findUnique: fn() },
      alertIncident: { findMany: fn() },
      itsmEvent: { findFirst: fn(), findMany: fn(), findUnique: fn(), update: fn() },
      team: { findFirst: fn(), findMany: fn() },
      user: { findMany: fn() },
      server: { findMany: fn() },
      userServerAccess: { findFirst: fn() },
    },
    outbox: {
      scheduleDelivery: vi.fn(), lockOutboundStream: vi.fn(), readTicketSnapshot: vi.fn(),
      enqueueTicketEvent: vi.fn(), listOutboundBacklog: vi.fn(), eventsWithQueuedDelivery: vi.fn(),
    },
    guard: { session: null as unknown },
    audit: vi.fn(),
  };
});

vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/ticket/outbox", () => ({ ...outbox, ITSM_OUTBOUND_JOB_TYPE: "itsm.outbound" }));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
  lockForTransaction: vi.fn(async () => undefined),
}));
vi.mock("@/lib/notification/service", () => ({
  createNotification: vi.fn(async () => ({})),
  createNotificationOnce: vi.fn(async () => undefined),
  announceStoredNotifications: vi.fn(async () => undefined),
  notificationContentData: vi.fn(() => ({})),
  STORED_NOTIFICATION_SELECT: {},
}));
vi.mock("@/lib/notification/email", () => ({ sendAlertEmail: vi.fn() }));
vi.mock("@/lib/notification/telegram", () => ({ sendAlertTelegram: vi.fn() }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: audit }));

const operator = { userId: "u_ops", username: "ops", roles: ["operator" as const], mustChangePassword: false, currentTeamId: "team_a" };

beforeEach(() => {
  vi.clearAllMocks();
  for (const group of Object.values(db)) {
    if (typeof group === "function") (group as ReturnType<typeof vi.fn>).mockReset();
    else for (const method of Object.values(group)) method.mockReset();
  }
  db.$transaction.mockImplementation(async (work: (tx: unknown) => unknown) => work(db));
  db.$queryRaw.mockResolvedValue([]);
  outbox.eventsWithQueuedDelivery.mockResolvedValue(new Set());
  outbox.listOutboundBacklog.mockResolvedValue(new Map());
  guard.session = operator;
});

describe("S4-P2-3: a deadline given on reopening or re-prioritising starts then", () => {
  const now = new Date("2026-11-20T12:00:00Z");

  it("counts a reopened ticket's SLA from the reopening", () => {
    // Closed three weeks ago: counted from its creation the deadline was long past, and the next sweep
    // raised the priority and notified every ticket manager.
    expect(ticketSlaUpdate({ status: "CLOSED", priority: "NORMAL" }, { status: "OPEN" }, now)).toEqual({
      slaDueAt: new Date(now.getTime() + SLA_DURATIONS_MS.NORMAL!), escalatedAt: null, escalatedTo: null,
    });
    expect(ticketSlaUpdate({ status: "RESOLVED", priority: "HIGH" }, { status: "IN_PROGRESS" }, now).slaDueAt)
      .toEqual(new Date("2026-11-20T20:00:00Z"));
  });

  it("counts a new priority's SLA from the change", () => {
    expect(ticketSlaUpdate({ status: "OPEN", priority: "NORMAL" }, { priority: "URGENT" }, now).slaDueAt)
      .toEqual(new Date("2026-11-20T14:00:00Z"));
  });

  it("leaves the deadline alone when nothing about it changed, or the ticket is finished", () => {
    expect(ticketSlaUpdate({ status: "OPEN", priority: "NORMAL" }, { status: "IN_PROGRESS" }, now)).toEqual({});
    expect(ticketSlaUpdate({ status: "OPEN", priority: "NORMAL" }, { priority: "NORMAL" }, now)).toEqual({});
    expect(ticketSlaUpdate({ status: "IN_PROGRESS", priority: "NORMAL" }, { status: "RESOLVED", priority: "URGENT" }, now)).toEqual({});
  });
});

describe("S4-P2-6: the people on a ticket hear about it", () => {
  it("tells the creator and the assignee, never the one who made the change", () => {
    const ticket = { createdBy: "u_creator", assigneeId: "u_assignee" };
    expect(ticketNoticeRecipients(ticket, "u_manager")).toEqual(["u_creator", "u_assignee"]);
    expect(ticketNoticeRecipients(ticket, "u_assignee")).toEqual(["u_creator"]);
    // A new assignee gets the assignment notice, not also the status one of the same update.
    expect(ticketNoticeRecipients(ticket, "u_manager", ["u_assignee"])).toEqual(["u_creator"]);
    expect(ticketNoticeRecipients({ createdBy: "u_creator", assigneeId: "u_creator" }, null)).toEqual(["u_creator"]);
    expect(ticketNoticeRecipients({ createdBy: "u_creator", assigneeId: null }, "u_creator")).toEqual([]);
  });

  it("has copy for every new notice in both languages", () => {
    const codes: NotificationMessageCode[] = ["ticketAssigned", "ticketStatusChanged", "ticketCommented", "costBudgetExhausted"];
    const params = { title: "Disk full", author: "Ada", fromKey: "ticketsDetail.status.OPEN", toKey: "ticketsDetail.status.RESOLVED", budget: "VPS", used: "120.00", currency: "CNY", percent: 120, limit: "100.00", threshold: 80 };
    for (const [dictionary, copy] of [[notificationCopy.en, ticketCopy.en], [notificationCopy.zh, ticketCopy.zh]] as const) {
      const translate = (key: string, vars?: Record<string, string | number>) =>
        (dictionary[key] ?? copy[key] ?? key).replace(/\{(\w+)\}/g, (_match, name: string) => String(vars?.[name] ?? `{${name}}`));
      for (const code of codes) {
        const rendered = localizeNotification({ title: "stored", message: "stored", messageCode: code, messageParams: params }, translate);
        expect(rendered.title).not.toBe("stored");
        expect(rendered.message).not.toBe("stored");
        expect(`${rendered.title} ${rendered.message}`).not.toMatch(/\{\w+\}/);
      }
    }
    expect(localizeNotification({ title: "", message: "", messageCode: "ticketStatusChanged", messageParams: params },
      (key, vars) => (notificationCopy.en[key] ?? ticketCopy.en[key] ?? key).replace(/\{(\w+)\}/g, (_m, name: string) => String(vars?.[name]))).message)
      .toBe("Ticket “Disk full” moved from Open to Resolved.");
  });
});
