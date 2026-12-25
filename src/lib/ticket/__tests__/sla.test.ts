import { beforeEach, describe, it, expect, vi } from "vitest";

const { prismaMocks, txMocks, loggerMocks, announceMock } = vi.hoisted(() => ({
  announceMock: vi.fn(),
  prismaMocks: { findMany: vi.fn(), transaction: vi.fn() },
  txMocks: {
    updateMany: vi.fn(),
    createEscalation: vi.fn(),
    findManagers: vi.fn(),
    createNotifications: vi.fn(),
  },
  loggerMocks: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@/lib/ticket/outbox", () => ({ enqueueTicketEvent: vi.fn() }));
vi.mock("@/lib/db", () => ({
  prisma: {
    ticket: { findMany: prismaMocks.findMany },
    $transaction: prismaMocks.transaction,
  },
}));
vi.mock("@/lib/logging", () => ({ createLogger: () => loggerMocks }));
vi.mock("@/lib/notification/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/notification/service")>()),
  announceStoredNotifications: announceMock,
}));

import { enqueueTicketEvent } from "@/lib/ticket/outbox";
import { escalateBreachedTickets, isSlaBreached } from "../sla";
import { computeSlaDueAt, getSlaStatus, SLA_DURATIONS_MS } from "../sla-policy";

describe("ticket SLA service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    txMocks.updateMany.mockResolvedValue([{ title: "Disk", assigneeId: null, slaDueAt: new Date("2026-01-01") }]);
    txMocks.createEscalation.mockResolvedValue({});
    txMocks.findManagers.mockResolvedValue([]);
    txMocks.createNotifications.mockResolvedValue([]);
    announceMock.mockResolvedValue(undefined);
    prismaMocks.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => callback({
      $queryRaw: vi.fn(async () => [{ id: "team-1" }]),
      ticket: { updateManyAndReturn: txMocks.updateMany },
      ticketEscalation: { create: txMocks.createEscalation },
      user: { findMany: txMocks.findManagers },
      notification: { createManyAndReturn: txMocks.createNotifications },
    }));
  });

  describe("SLA_DURATIONS_MS", () => {
    it("defines durations for all priority levels", () => {
      expect(SLA_DURATIONS_MS.URGENT).toBe(2 * 60 * 60 * 1000);
      expect(SLA_DURATIONS_MS.HIGH).toBe(8 * 60 * 60 * 1000);
      expect(SLA_DURATIONS_MS.NORMAL).toBe(24 * 60 * 60 * 1000);
      expect(SLA_DURATIONS_MS.LOW).toBe(72 * 60 * 60 * 1000);
    });
  });

  describe("computeSlaDueAt", () => {
    it("computes due date based on priority", () => {
      const created = new Date("2026-01-01T00:00:00Z");
      const due = computeSlaDueAt(created, "URGENT");
      expect(due).toEqual(new Date("2026-01-01T02:00:00Z"));
    });

    it("defaults to NORMAL duration for unknown priority", () => {
      const created = new Date("2026-01-01T00:00:00Z");
      const due = computeSlaDueAt(created, "UNKNOWN");
      expect(due).toEqual(new Date("2026-01-02T00:00:00Z"));
    });
  });

  describe("isSlaBreached", () => {
    it("returns false when slaDueAt is null", () => {
      expect(isSlaBreached({ slaDueAt: null, status: "OPEN" })).toBe(false);
    });

    it("returns false when ticket is CLOSED", () => {
      const past = new Date(Date.now() - 10000);
      expect(isSlaBreached({ slaDueAt: past, status: "CLOSED" })).toBe(false);
    });

    it("returns false when ticket is RESOLVED", () => {
      const past = new Date(Date.now() - 10000);
      expect(isSlaBreached({ slaDueAt: past, status: "RESOLVED" })).toBe(false);
    });

    it("returns true when due date is past and ticket is OPEN", () => {
      const past = new Date(Date.now() - 10000);
      expect(isSlaBreached({ slaDueAt: past, status: "OPEN" })).toBe(true);
    });

    it("returns false when due date is in the future", () => {
      const future = new Date(Date.now() + 10000);
      expect(isSlaBreached({ slaDueAt: future, status: "OPEN" })).toBe(false);
    });
  });

  describe("getSlaStatus", () => {
    it("returns 'none' when slaDueAt is null", () => {
      expect(getSlaStatus({ slaDueAt: null, status: "OPEN" })).toBe("none");
    });

    it("returns 'none' when ticket is CLOSED", () => {
      const past = new Date(Date.now() - 10000);
      expect(getSlaStatus({ slaDueAt: past, status: "CLOSED" })).toBe("none");
    });

    it("returns 'breached' when due date is past", () => {
      const past = new Date(Date.now() - 10000);
      expect(getSlaStatus({ slaDueAt: past, status: "IN_PROGRESS" })).toBe("breached");
    });

    it("returns 'warning' when less than 1 hour remains", () => {
      const soon = new Date(Date.now() + 30 * 60 * 1000); // 30 min
      expect(getSlaStatus({ slaDueAt: soon, status: "OPEN" })).toBe("warning");
    });

    it("returns 'ok' when more than 1 hour remains", () => {
      const later = new Date(Date.now() + 5 * 60 * 60 * 1000); // 5 hours
      expect(getSlaStatus({ slaDueAt: later, status: "OPEN" })).toBe("ok");
    });

    it("judges a list card in the browser from the ISO string it was sent and the page's clock", () => {
      const now = Date.parse("2026-03-01T12:00:00.000Z");
      expect(getSlaStatus({ slaDueAt: "2026-03-01T12:30:00.000Z", status: "OPEN" }, now)).toBe("warning");
      expect(getSlaStatus({ slaDueAt: "2026-03-01T11:59:59.000Z", status: "IN_PROGRESS" }, now)).toBe("breached");
      expect(getSlaStatus({ slaDueAt: "2026-03-01T14:00:00.000Z", status: "OPEN" }, now)).toBe("ok");
      expect(getSlaStatus({ slaDueAt: "2026-03-01T11:00:00.000Z", status: "RESOLVED" }, now)).toBe("none");
    });
  });

  describe("escalateBreachedTickets", () => {
  it("scopes manual sweeps to the current team when requested", async () => {
    prismaMocks.findMany.mockResolvedValue([]);

    await expect(escalateBreachedTickets({ teamId: "team-1" })).resolves.toBe(0);

    expect(prismaMocks.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ teamId: "team-1" }),
      }),
    );
  });

  it("skips a deleted customer's tickets on the fleet-wide sweep, keeping the retry condition", async () => {
    // They were re-escalated every hour, notifying its ticket managers.
    prismaMocks.findMany.mockResolvedValue([]);
    await escalateBreachedTickets();
    const where = prismaMocks.findMany.mock.calls[0]![0].where;
    expect(where.AND).toEqual([{ OR: [{ teamId: null }, { team: { deletedAt: null } }] }]);
    expect(where.OR).toEqual([{ escalatedAt: null }, { escalatedAt: { lt: expect.any(Date) } }]);
  });

  it("keeps an empty sweep out of production info logs", async () => {
      prismaMocks.findMany.mockResolvedValue([]);

      await expect(escalateBreachedTickets()).resolves.toBe(0);

      expect(loggerMocks.debug).toHaveBeenCalledWith("SLA escalation sweep complete", { breached: 0, escalated: 0 });
      expect(loggerMocks.info).not.toHaveBeenCalledWith("SLA escalation sweep complete", expect.anything());
    });

    it.each([[null, 1], [new Date("2026-01-01T02:00:00Z"), 0]])("tells once that an urgent ticket is late, and raises nothing (last told %s)", async (escalatedAt, told) => {
      const dueAt = new Date("2026-01-01T00:00:00Z");
      txMocks.createNotifications.mockResolvedValue([]);
      prismaMocks.findMany.mockResolvedValue([
        { id: "ticket-urgent", teamId: "team-1", status: "OPEN", priority: "URGENT", assigneeId: null, title: "Top", slaDueAt: dueAt, escalatedAt },
      ]);
      txMocks.findManagers.mockResolvedValue([{ id: "mgr-1" }]);

      await expect(escalateBreachedTickets()).resolves.toBe(0);

      expect(txMocks.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ escalatedAt: expect.any(Date) }),
        }),
      );
      // priority must not be rewritten as a fake change
      const data = txMocks.updateMany.mock.calls[0]![0]!.data as Record<string, unknown>;
      expect(data.priority).toBeUndefined();
      expect(txMocks.createEscalation).not.toHaveBeenCalled();
      expect(enqueueTicketEvent).not.toHaveBeenCalled();
      expect(txMocks.createNotifications).toHaveBeenCalledTimes(told);
      if (told) expect(txMocks.createNotifications.mock.calls[0]![0].data[0]).toMatchObject({ messageCode: "ticketSlaBreached", userId: "mgr-1" });
    });

    describe("telling the managers", () => {
      const dueAt = new Date("2026-01-01T00:00:00Z");
      const ticket = { id: "ticket-1", teamId: "team-1", status: "OPEN", priority: "NORMAL", assigneeId: null, title: "Disk", slaDueAt: dueAt, escalatedAt: null };
      const stored = [
        { id: "n1", userId: "mgr-1", title: "t", message: "m", messageCode: "ticketSlaEscalated", messageParams: {}, actionUrl: "/tickets/ticket-1", teamId: "team-1", createdAt: dueAt },
        { id: "n2", userId: "mgr-2", title: "t", message: "m", messageCode: "ticketSlaEscalated", messageParams: {}, actionUrl: "/tickets/ticket-1", teamId: "team-1", createdAt: dueAt },
      ];
      const tx = {
        $queryRaw: vi.fn(async () => [{ id: "team-1" }]),
        ticket: { updateManyAndReturn: txMocks.updateMany },
        ticketEscalation: { create: txMocks.createEscalation },
        user: { findMany: txMocks.findManagers },
        notification: { createManyAndReturn: txMocks.createNotifications },
      };

      beforeEach(() => {
        prismaMocks.findMany.mockResolvedValue([ticket]);
        txMocks.findManagers.mockResolvedValue([{ id: "mgr-1" }, { id: "mgr-2" }]);
        txMocks.createNotifications.mockResolvedValue(stored);
      });

      it("announces their notices to the open pages, once the escalation is committed", async () => {
        // Written with one insert inside the transaction, they reached no page:
        // no toast, and the badge kept its old number until a reload.
        let announcedBeforeCommit = false;
        prismaMocks.transaction.mockImplementationOnce(async (callback: (client: unknown) => unknown) => {
          const result = await callback(tx);
          announcedBeforeCommit = announceMock.mock.calls.length > 0;
          return result;
        });

        await expect(escalateBreachedTickets()).resolves.toBe(1);

        expect(enqueueTicketEvent).toHaveBeenCalledWith(tx, expect.objectContaining({ title: "Disk" }), "ticket.updated");
        expect(txMocks.createNotifications).toHaveBeenCalledWith(
          expect.objectContaining({
            data: [
              expect.objectContaining({ userId: "mgr-1", type: "ticket_escalation", teamId: "team-1", actionUrl: "/tickets/ticket-1", messageCode: "ticketSlaEscalated" }),
              expect.objectContaining({ userId: "mgr-2", type: "ticket_escalation" }),
            ],
          }),
        );
        expect(announcedBeforeCommit).toBe(false);
        expect(announceMock).toHaveBeenCalledTimes(1);
        expect(announceMock).toHaveBeenCalledWith(stored);
      });

      it("pages past the first thousand eligible recipients and uses the claimed assignee and live owner", async () => {
        const first = Array.from({ length: 1000 }, (_, i) => ({ id: "manager-" + String(i).padStart(4, "0") }));
        txMocks.findManagers.mockResolvedValueOnce(first).mockResolvedValueOnce([{ id: "manager-1000" }]);
        await expect(escalateBreachedTickets()).resolves.toBe(1);
        expect(txMocks.findManagers.mock.calls[1]![0]).toMatchObject({ where: { id: { gt: "manager-0999" } }, orderBy: { id: "asc" } });
        expect(txMocks.createNotifications.mock.calls[0]![0].data).toHaveLength(1000);
        expect(txMocks.createNotifications.mock.calls[1]![0].data).toMatchObject([{ userId: "manager-1000" }]);
        expect(txMocks.updateMany.mock.calls[0]![0].where).toMatchObject({
          assigneeId: null, teamId: ticket.teamId, AND: [{ OR: [{ teamId: null }, { team: { deletedAt: null } }] }],
        });
      });

      it("leaves the history and notices alone when reassignment wins the claim", async () => {
        txMocks.updateMany.mockResolvedValueOnce([]);
        await expect(escalateBreachedTickets()).resolves.toBe(0);
        expect(txMocks.createEscalation).not.toHaveBeenCalled();
      expect(enqueueTicketEvent).not.toHaveBeenCalled();
        expect(txMocks.createNotifications).not.toHaveBeenCalled();
      });

      it("announces nothing for an escalation that did not commit", async () => {
        prismaMocks.transaction.mockImplementationOnce(async (callback: (client: unknown) => unknown) => {
          await callback(tx);
          throw new Error("could not serialize access");
        });

        await expect(escalateBreachedTickets()).rejects.toThrow("Failed to escalate 1 of 1 ticket(s): ticket-1");

        expect(announceMock).not.toHaveBeenCalled();
      });

      it("counts the escalation even when the announcement cannot be delivered", async () => {
        announceMock.mockRejectedValueOnce(new Error("bus down"));

        await expect(escalateBreachedTickets()).resolves.toBe(1);
      });
    });

    it("processes the remaining tickets but rejects the sweep when one transaction fails", async () => {
      const dueAt = new Date("2026-01-01T00:00:00Z");
      prismaMocks.findMany.mockResolvedValue([
        { id: "ticket-failed", teamId: "team-1", status: "OPEN", priority: "NORMAL", assigneeId: null, title: "Failed", slaDueAt: dueAt, escalatedAt: null },
        { id: "ticket-ok", teamId: "team-1", status: "OPEN", priority: "NORMAL", assigneeId: null, title: "OK", slaDueAt: dueAt, escalatedAt: null },
      ]);
      prismaMocks.transaction
        .mockRejectedValueOnce(new Error("database unavailable"))
        .mockImplementationOnce(async (callback: (tx: unknown) => unknown) => callback({
          $queryRaw: vi.fn(async () => [{ id: "team-1" }]),
          ticket: { updateManyAndReturn: txMocks.updateMany },
          ticketEscalation: { create: txMocks.createEscalation },
          user: { findMany: txMocks.findManagers },
          notification: { createManyAndReturn: txMocks.createNotifications },
        }));

      await expect(escalateBreachedTickets()).rejects.toThrow("Failed to escalate 1 of 2 ticket(s): ticket-failed");

      expect(prismaMocks.transaction).toHaveBeenCalledTimes(2);
      expect(txMocks.createEscalation).toHaveBeenCalledTimes(1);
      expect(loggerMocks.info).toHaveBeenCalledWith("Ticket SLA escalated", expect.objectContaining({ ticketId: "ticket-ok" }));
    });
  });
});
