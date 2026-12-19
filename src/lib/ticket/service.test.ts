import { describe, expect, it, vi, beforeEach, onTestFinished } from "vitest";
import type { Prisma } from "@prisma/client";
const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    $queryRaw: vi.fn(),
    ticket: {
      create: vi.fn(),
      findMany: vi.fn(),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    ticketComment: { create: vi.fn() },
    server: { findFirst: vi.fn() },
    commandRequest: { findFirst: vi.fn() },
    teamMember: { findUnique: vi.fn() },
    itsmConnection: { findMany: vi.fn().mockResolvedValue([]) },
    ticketEscalation: { create: vi.fn() },
    // The people on a ticket are told about its changes (./notify).
    user: { findMany: vi.fn().mockResolvedValue([]) },
    notification: { createManyAndReturn: vi.fn().mockResolvedValue([]) },
  },
}));
// Status changes commit with their timeline line; the mock runs the transaction on itself.
Object.assign(mockPrisma, { $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(mockPrisma)) });
vi.mock("@/lib/db", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/ticket/outbox", () => ({ enqueueTicketEvent: vi.fn() }));
vi.mock("@/lib/notification/service", () => ({
  announceStoredNotifications: vi.fn(async () => undefined),
  notificationContentData: vi.fn((content: { notice: { code: string; params?: object } }) => ({
    title: content.notice.code, message: "", messageCode: content.notice.code, messageParams: content.notice.params,
  })),
  STORED_NOTIFICATION_SELECT: {},
}));
vi.mock("@/lib/auth/authorization", async (importOriginal) => importOriginal<typeof import("@/lib/auth/authorization")>());
const { createTicket, updateTicketStatus, addTicketComment, canViewTicket, listTickets, getTicketById } = await import("./service");

const teamSession = { userId: "u1", roles: ["operator"] as never[], currentTeamId: "team-a" };
const adminSession = { userId: "admin", roles: ["admin"] as never[], currentTeamId: "team-a" };

describe("ticket service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.ticket.findUnique.mockReset();
    mockPrisma.ticket.findFirst.mockReset();
    mockPrisma.ticket.update.mockReset().mockImplementation(async ({ data }) => ({ id: "tk1", ...data }));
  });
  it("creates tickets and validates status transitions", async () => {
    mockPrisma.ticket.create.mockImplementation(async ({ data }: any) => ({ id: "tk1", ...data }));
    const ticket = await createTicket({ title: "Need VPS", description: "Please add node", createdBy: "u1" });
    expect(ticket.status).toBe("OPEN");
    await expect(updateTicketStatus({ id: "tk1", status: "BAD" })).rejects.toThrow(/状态无效|status is invalid/);
  });

  it("rejects related server outside team scope on create", async () => {
    mockPrisma.server.findFirst.mockResolvedValueOnce(null);
    await expect(
      createTicket({
        title: "Need VPS",
        description: "Please add node",
        createdBy: "u1",
        relatedServerId: "srv-foreign",
        session: teamSession,
      }),
    ).rejects.toThrow(/关联服务器不存在|Related server not found/);
    expect(mockPrisma.ticket.create).not.toHaveBeenCalled();
    expect(mockPrisma.server.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "srv-foreign",
          teamId: "team-a",
          AND: [
            { teamId: "team-a" },
            expect.objectContaining({ OR: expect.any(Array) }),
          ],
        },
      }),
    );
  });

  it("rejects related command outside team scope on create", async () => {
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce(null);
    await expect(
      createTicket({
        title: "Need VPS",
        description: "Please add node",
        createdBy: "u1",
        relatedCommandId: "cmd-foreign",
        session: teamSession,
      }),
    ).rejects.toThrow(/关联命令请求不存在|Related command/);
    expect(mockPrisma.ticket.create).not.toHaveBeenCalled();
  });

  it("accepts related server under team scope on create", async () => {
    mockPrisma.server.findFirst.mockResolvedValueOnce({ id: "srv1" });
    mockPrisma.ticket.create.mockImplementation(async ({ data }: any) => ({ id: "tk1", ...data }));
    await createTicket({
      title: "Need VPS",
      description: "Please add node",
      createdBy: "u1",
      relatedServerId: "srv1",
      session: teamSession,
    });
    expect(mockPrisma.ticket.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ relatedServerId: "srv1", teamId: "team-a" }),
      }),
    );
  });

  it("forbids linking a server or command on ticket creation when the caller lacks server:read or command:read", async () => {
    const ticketOnlySession = {
      userId: "u1",
      roles: [] as never[],
      permissions: ["ticket:create" as const],
      currentTeamId: "team-a",
    };
    await expect(
      createTicket({
        title: "Need VPS",
        description: "Please add node",
        createdBy: "u1",
        relatedServerId: "srv1",
        session: ticketOnlySession,
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(mockPrisma.server.findFirst).not.toHaveBeenCalled();

    await expect(
      createTicket({
        title: "Need command",
        description: "Please check command",
        createdBy: "u1",
        relatedCommandId: "cmd1",
        session: ticketOnlySession,
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(mockPrisma.commandRequest.findFirst).not.toHaveBeenCalled();
  });

  it("updates assignee without requiring a status change", async () => {
    mockPrisma.ticket.findUnique.mockResolvedValueOnce({ id: "tk1", teamId: null });
    mockPrisma.ticket.update.mockResolvedValueOnce({ id: "tk1", status: "OPEN", assigneeId: "u2" });

    await updateTicketStatus({ id: "tk1", assigneeId: "u2" });

    expect(mockPrisma.ticket.update).toHaveBeenCalledWith({
      where: { id: "tk1" },
      data: { assigneeId: "u2" },
    });
  });

  it("rejects assignee outside ticket team when session is present", async () => {
    mockPrisma.ticket.findUnique.mockResolvedValueOnce({ teamId: "team-a" });
    mockPrisma.teamMember.findUnique.mockResolvedValueOnce(null);

    await expect(
      updateTicketStatus({ id: "tk1", assigneeId: "foreign-user", session: teamSession }),
    ).rejects.toThrow(/不是当前客户的账号|not a member of this customer/);
    expect(mockPrisma.ticket.update).not.toHaveBeenCalled();
  });

  it("allows self-assignment without membership lookup", async () => {
    mockPrisma.ticket.findUnique
      .mockResolvedValueOnce({ teamId: "team-a" });

    await updateTicketStatus({ id: "tk1", assigneeId: "u1", session: teamSession });

    expect(mockPrisma.teamMember.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.ticket.update).toHaveBeenCalled();
  });

  it("preserves assignee when status changes omit assigneeId and clears assignee only for explicit null", async () => {
    mockPrisma.ticket.findUnique.mockResolvedValue({ id: "tk1", status: "OPEN", teamId: null });
    mockPrisma.ticket.update.mockResolvedValue({ id: "tk1" });

    await updateTicketStatus({ id: "tk1", status: "IN_PROGRESS" });
    await updateTicketStatus({ id: "tk1", assigneeId: null });

    expect(mockPrisma.ticket.update).toHaveBeenCalledWith({
      where: { id: "tk1" },
      data: { status: "IN_PROGRESS", closedAt: null },
    });
    expect(mockPrisma.ticket.update).toHaveBeenCalledWith({
      where: { id: "tk1" },
      data: { assigneeId: null },
    });
  });

  it("rejects invalid status transitions (state machine)", async () => {
    // OPEN → CLOSED is not a valid transition (must go through IN_PROGRESS→RESOLVED→CLOSED)
    mockPrisma.ticket.findUnique.mockResolvedValueOnce({ id: "tk1", status: "OPEN", teamId: null });
    await expect(updateTicketStatus({ id: "tk1", status: "CLOSED" })).rejects.toThrow();

    // CLOSED → IN_PROGRESS is not valid (only CLOSED → OPEN)
    mockPrisma.ticket.findUnique.mockResolvedValueOnce({ id: "tk1", status: "CLOSED", teamId: null });
    await expect(updateTicketStatus({ id: "tk1", status: "IN_PROGRESS" })).rejects.toThrow();

    // RESOLVED → OPEN is not valid
    mockPrisma.ticket.findUnique.mockResolvedValueOnce({ id: "tk1", status: "RESOLVED", teamId: null });
    await expect(updateTicketStatus({ id: "tk1", status: "OPEN" })).rejects.toThrow();

    // update should not have been called for any of the rejected transitions
    expect(mockPrisma.ticket.update).not.toHaveBeenCalled();
  });

  it("accepts valid status transitions", async () => {
    // OPEN → IN_PROGRESS (valid)
    mockPrisma.ticket.findUnique
      .mockResolvedValueOnce({ id: "tk1", status: "OPEN", teamId: null });
    mockPrisma.ticket.update.mockResolvedValueOnce({ id: "tk1", status: "IN_PROGRESS" });
    await updateTicketStatus({ id: "tk1", status: "IN_PROGRESS" });
    expect(mockPrisma.ticket.update).toHaveBeenLastCalledWith({
      where: { id: "tk1" },
      data: { status: "IN_PROGRESS", closedAt: null },
    });

    // IN_PROGRESS → RESOLVED (valid)
    mockPrisma.ticket.findUnique
      .mockResolvedValueOnce({ id: "tk1", status: "IN_PROGRESS", teamId: null });
    mockPrisma.ticket.update.mockResolvedValueOnce({ id: "tk1", status: "RESOLVED" });
    await updateTicketStatus({ id: "tk1", status: "RESOLVED" });

    // RESOLVED → CLOSED (valid, sets closedAt)
    mockPrisma.ticket.findUnique
      .mockResolvedValueOnce({ id: "tk1", status: "RESOLVED", teamId: null });
    mockPrisma.ticket.update.mockResolvedValueOnce({ id: "tk1", status: "CLOSED" });
    await updateTicketStatus({ id: "tk1", status: "CLOSED" });
    expect(mockPrisma.ticket.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "CLOSED", closedAt: expect.any(Date) }) }),
    );

    // CLOSED → OPEN (re-open, valid, clears closedAt)
    mockPrisma.ticket.findUnique
      .mockResolvedValueOnce({ id: "tk1", status: "CLOSED", teamId: null, createdAt: new Date(), priority: "NORMAL" });
    mockPrisma.ticket.update.mockResolvedValueOnce({ id: "tk1", status: "OPEN" });
    await updateTicketStatus({ id: "tk1", status: "OPEN" });
    expect(mockPrisma.ticket.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "OPEN", closedAt: null }) }),
    );
  });

  it("adds non-empty comments", async () => {
    await expect(addTicketComment({ ticketId: "tk1", authorId: "u1", body: "  " })).rejects.toThrow(/不能为空|cannot be empty/);
  });

  it("returns comment authors for newly added comments", async () => {
    mockPrisma.ticket.findFirst.mockResolvedValueOnce({ id: "tk1" });
    mockPrisma.ticketComment.create.mockResolvedValueOnce({ id: "c1", author: { id: "u1", username: "alice", displayName: null } });

    await addTicketComment({ ticketId: "tk1", authorId: "u1", body: " please check " });

    expect(mockPrisma.ticketComment.create).toHaveBeenCalledWith({
      data: { ticketId: "tk1", authorId: "u1", body: "please check" },
      include: { author: { select: { id: true, username: true, displayName: true } } },
    });
  });

  it("allows creators and assignees to view their own ticket", async () => {
    mockPrisma.ticket.findUnique.mockResolvedValueOnce({ createdBy: "u1", assigneeId: null });
    mockPrisma.ticket.findUnique.mockResolvedValueOnce({ createdBy: "u2", assigneeId: "u1" });
    mockPrisma.ticket.findUnique.mockResolvedValueOnce({ createdBy: "u2", assigneeId: null });

    await expect(canViewTicket("tk1", "u1")).resolves.toBe(true);
    await expect(canViewTicket("tk2", "u1")).resolves.toBe(true);
    await expect(canViewTicket("tk3", "u1")).resolves.toBe(false);
  });

  it("lists all tickets only when includeAll is explicit", async () => {
    mockPrisma.ticket.findMany.mockResolvedValue([]);

    await listTickets({ userId: "u1", includeAll: false });
    await listTickets({ userId: "u1", includeAll: true });

    // Each list reads open work (whatever its age) and recent history.
    const mine = { OR: [{ createdBy: "u1" }, { assigneeId: "u1" }] };
    const active = { status: { in: ["OPEN", "IN_PROGRESS"] } };
    expect(mockPrisma.ticket.findMany).toHaveBeenNthCalledWith(1, expect.objectContaining({ where: { AND: [mine, active] } }));
    expect(mockPrisma.ticket.findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({ where: mine, take: 200 }));
    expect(mockPrisma.ticket.findMany).toHaveBeenNthCalledWith(3, expect.objectContaining({ where: { AND: [{}, active] } }));
    expect(mockPrisma.ticket.findMany).toHaveBeenNthCalledWith(4, expect.objectContaining({ where: {}, take: 200 }));
  });

  it("scopes getTicketById with teamWhere for non-admin sessions", async () => {
    mockPrisma.ticket.findFirst.mockResolvedValueOnce({ id: "tk1", teamId: "team-a", title: "A", comments: [] });

    await getTicketById("tk1", teamSession);

    expect(mockPrisma.ticket.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "tk1",
          AND: expect.arrayContaining([{ teamId: "team-a", team: { deletedAt: null } }]),
        },
      }),
    );
    expect(mockPrisma.ticket.findUnique).not.toHaveBeenCalled();
  });

  it("keeps getTicketById unscoped without session (system path)", async () => {
    mockPrisma.ticket.findUnique.mockResolvedValueOnce({ id: "tk1", title: "A", comments: [] });

    await getTicketById("tk1");

    expect(mockPrisma.ticket.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "tk1" } }));
  });

  it("scopes canViewTicket with teamWhere so foreign-team tickets are invisible", async () => {
    mockPrisma.ticket.findFirst.mockResolvedValueOnce(null);

    await expect(canViewTicket("tk-other", "u1", teamSession)).resolves.toBe(false);
    expect(mockPrisma.ticket.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "tk-other", teamId: "team-a", team: { deletedAt: null },
        },
      }),
    );
  });

  it("scopes updateTicketStatus mutations with teamWhere", async () => {
    mockPrisma.ticket.findUnique
      .mockResolvedValueOnce({ id: "tk1", status: "OPEN", teamId: "team-a" });

    await updateTicketStatus({ id: "tk1", status: "IN_PROGRESS", session: teamSession });

    expect(mockPrisma.ticket.update).toHaveBeenCalledWith({
      where: {
        id: "tk1", teamId: "team-a", team: { deletedAt: null },
      },
      data: { status: "IN_PROGRESS", closedAt: null },
    });
  });

  it("throws NotFound when updateTicketStatus targets a foreign-team ticket", async () => {
    mockPrisma.ticket.findUnique.mockResolvedValueOnce(null);

    await expect(updateTicketStatus({ id: "tk-x", status: "IN_PROGRESS", session: teamSession })).rejects.toThrow(
      /工单不存在|Ticket not found/,
    );
  });

  it("guards addTicketComment with team-scoped existence check", async () => {
    mockPrisma.ticket.findFirst.mockResolvedValueOnce(null);

    await expect(
      addTicketComment({ ticketId: "tk-x", authorId: "u1", body: "hi", session: teamSession }),
    ).rejects.toThrow(/工单不存在|Ticket not found/);
    expect(mockPrisma.ticketComment.create).not.toHaveBeenCalled();
  });

  it("admin viewing all customers excludes archived customers on getTicketById", async () => {
    mockPrisma.ticket.findFirst.mockResolvedValueOnce({ id: "tk1", comments: [] });

    await getTicketById("tk1", { ...adminSession, currentTeamId: null });

    expect(mockPrisma.ticket.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "tk1", AND: [{ team: { isNot: { deletedAt: { not: null } } } }] },
      }),
    );
  });

  it("recomputes slaDueAt from the moment the priority changes on an open ticket", async () => {
    // The ticket is four days old: counted from its creation, the two-hour URGENT deadline was already
    // past when the priority was saved, and the next SLA sweep escalated it at once.
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    vi.setSystemTime(new Date("2026-01-05T00:00:00Z"));
    mockPrisma.ticket.findUnique
      .mockResolvedValueOnce({ status: "OPEN", teamId: "team_a", createdAt: new Date("2026-01-01T00:00:00Z") });
    const session = { userId: "u1", roles: ["admin"] as any, currentTeamId: "team_a" };
    const updated = await updateTicketStatus({
      id: "tk1",
      status: "IN_PROGRESS",
      priority: "URGENT",
      session,
      skipItsmFanOut: true,
    });
    expect(mockPrisma.ticket.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "IN_PROGRESS",
          priority: "URGENT",
          slaDueAt: new Date("2026-01-05T02:00:00Z"),
          escalatedAt: null,
        }),
      }),
    );
    expect(updated.priority).toBe("URGENT");
  });

  it("recomputes SLA on reopen (RESOLVED→IN_PROGRESS) with a priority change", async () => {
    // Regression: the guard must key off the RESULTING status, not the stale
    // pre-transition row. Reopening a RESOLVED ticket makes it active again, so
    // a priority change here must produce a fresh SLA deadline.
    mockPrisma.ticket.findUnique
      .mockResolvedValueOnce({ status: "RESOLVED", teamId: "team_a", createdAt: new Date("2026-01-01T00:00:00Z") });
    const session = { userId: "u1", roles: ["admin"] as any, currentTeamId: "team_a" };
    await updateTicketStatus({ id: "tk1", status: "IN_PROGRESS", priority: "HIGH", session, skipItsmFanOut: true });
    const data = mockPrisma.ticket.update.mock.calls[0]![0].data;
    expect(data.slaDueAt).toBeInstanceOf(Date);
    expect(data.escalatedAt).toBeNull();
  });

  it("reopens a resolved ticket with the SLA for the priority set while resolved", async () => {
    const createdAt = new Date("2026-01-01T00:00:00Z");
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    vi.setSystemTime(createdAt);
    const row = { id: "tk1", createdAt, escalatedAt: createdAt, escalatedTo: "u2" };
    const write = ({ data }: { data: object }) => Object.assign(row, data);
    const db = {
      $queryRaw: vi.fn(),
      ticket: {
        create: write,
        findUnique: () => ({ ...row }),
        update: write,
      },
      ticketEscalation: { create: vi.fn() },
    } as unknown as Prisma.TransactionClient;
    const context = { db, session: teamSession, skipItsmFanOut: true };
    const ticket = await createTicket({ ...context, title: "Disk full", description: "d", createdBy: "u1", priority: "LOW" });
    const lowDeadline = new Date("2026-01-04T00:00:00Z");
    expect(ticket.slaDueAt).toEqual(lowDeadline);
    const target = { ...context, id: ticket.id };
    await updateTicketStatus({ ...target, status: "IN_PROGRESS" });
    await updateTicketStatus({ ...target, status: "RESOLVED" });
    expect(await updateTicketStatus({ ...target, priority: "HIGH" })).toMatchObject({
      status: "RESOLVED", priority: "HIGH", slaDueAt: lowDeadline, escalatedTo: "u2",
    });
    vi.setSystemTime(new Date("2026-01-01T06:00:00Z"));
    // Reopened six hours in: the eight HIGH hours run from the reopening, not from the creation.
    expect(await updateTicketStatus({ ...target, status: "IN_PROGRESS" })).toMatchObject({
      status: "IN_PROGRESS", priority: "HIGH", slaDueAt: new Date("2026-01-01T14:00:00Z"),
      escalatedAt: null, escalatedTo: null,
    });
  });

  describe("notices to the people on the ticket (S4-P2-6, S4-P2-12)", () => {
    const manager = { userId: "u_manager", roles: ["admin"] as never[], currentTeamId: "team-a" };
    const ticket = { id: "tk1", title: "Disk full", status: "OPEN", priority: "NORMAL", teamId: "team-a", createdBy: "u_creator", assigneeId: null as string | null };
    const noticesTo = () => mockPrisma.notification.createManyAndReturn.mock.calls.flatMap(([arg]) =>
      (arg.data as Array<{ userId: string; type: string; messageCode: string; actionUrl: string; teamId: string }>).map((row) => [row.userId, row.type]));

    beforeEach(() => {
      mockPrisma.user.findMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.map((id) => ({ id })));
      mockPrisma.notification.createManyAndReturn.mockImplementation(async ({ data }: { data: unknown[] }) => data);
    });
    /** The row the update reads under its lock, and what the write returns for it. */
    const stored = (row: typeof ticket) => {
      mockPrisma.ticket.findUnique.mockResolvedValueOnce(row);
      mockPrisma.ticket.update.mockReset().mockImplementation(async ({ data }) => ({ ...row, ...data }));
    };

    it("tells the new assignee about the assignment, with a link to the ticket", async () => {
      stored(ticket);
      await updateTicketStatus({ id: "tk1", assigneeId: "u_assignee", session: manager, skipItsmFanOut: true });

      expect(mockPrisma.notification.createManyAndReturn).toHaveBeenCalledTimes(1);
      expect(mockPrisma.notification.createManyAndReturn.mock.calls[0]![0].data).toEqual([
        expect.objectContaining({ userId: "u_assignee", type: "ticket_assigned", messageCode: "ticketAssigned", actionUrl: "/tickets/tk1", teamId: "team-a" }),
      ]);
    });

    it("does not tell a manager about a ticket they assigned to themselves", async () => {
      stored(ticket);
      await updateTicketStatus({ id: "tk1", assigneeId: "u_manager", session: manager, skipItsmFanOut: true });
      expect(mockPrisma.notification.createManyAndReturn).not.toHaveBeenCalled();
    });

    it("tells the creator and the assignee about a status change, but not whoever made it", async () => {
      stored({ ...ticket, assigneeId: "u_assignee" });
      await updateTicketStatus({ id: "tk1", status: "IN_PROGRESS", session: manager, skipItsmFanOut: true });
      expect(noticesTo()).toEqual([["u_creator", "ticket_status"], ["u_assignee", "ticket_status"]]);
      expect(mockPrisma.notification.createManyAndReturn.mock.calls[0]![0].data[0]).toMatchObject({
        messageParams: { title: "Disk full", fromKey: "ticketsDetail.status.OPEN", toKey: "ticketsDetail.status.IN_PROGRESS" },
      });

      mockPrisma.notification.createManyAndReturn.mockClear();
      stored({ ...ticket, assigneeId: "u_assignee" });
      await updateTicketStatus({ id: "tk1", status: "IN_PROGRESS", session: { ...manager, userId: "u_assignee" }, skipItsmFanOut: true });
      expect(noticesTo()).toEqual([["u_creator", "ticket_status"]]);
    });

    it("gives a ticket assigned and moved in one update one notice per person", async () => {
      stored(ticket);
      await updateTicketStatus({ id: "tk1", status: "IN_PROGRESS", assigneeId: "u_assignee", session: manager, skipItsmFanOut: true });
      expect(noticesTo()).toEqual([["u_assignee", "ticket_assigned"], ["u_creator", "ticket_status"]]);
    });

    it("skips accounts that can no longer sign in", async () => {
      stored({ ...ticket, assigneeId: "u_assignee" });
      mockPrisma.user.findMany.mockResolvedValueOnce([{ id: "u_assignee" }]);
      await updateTicketStatus({ id: "tk1", status: "IN_PROGRESS", session: manager, skipItsmFanOut: true });
      expect(mockPrisma.user.findMany).toHaveBeenCalledWith({ where: { id: { in: ["u_creator", "u_assignee"] }, status: { not: "DISABLED" } }, select: { id: true } });
      expect(noticesTo()).toEqual([["u_assignee", "ticket_status"]]);
    });

    it("stamps the ticket and tells the others when a reply is added", async () => {
      vi.useFakeTimers();
      onTestFinished(() => { vi.useRealTimers(); });
      vi.setSystemTime(new Date("2026-11-20T12:00:00Z"));
      mockPrisma.ticket.update.mockReset().mockResolvedValue({});
      mockPrisma.ticket.findFirst.mockResolvedValueOnce({ ...ticket, assigneeId: "u_assignee" });
      mockPrisma.ticketComment.create.mockResolvedValueOnce({ id: "c1", body: "on it", author: { id: "u_assignee", username: "ada", displayName: "Ada" } });

      await addTicketComment({ ticketId: "tk1", authorId: "u_assignee", body: " on it ", session: { ...manager, userId: "u_assignee" }, skipItsmFanOut: true });

      // Lists order by updatedAt: an answered ticket rises, and shows the reply's time after a reload.
      expect(mockPrisma.ticket.update).toHaveBeenCalledWith({ where: { id: "tk1" }, data: { updatedAt: new Date("2026-11-20T12:00:00Z") } });
      expect(mockPrisma.notification.createManyAndReturn.mock.calls[0]![0].data).toEqual([
        expect.objectContaining({ userId: "u_creator", type: "ticket_comment", actionUrl: "/tickets/tk1", messageParams: { title: "Disk full", author: "Ada" } }),
      ]);
    });

    it("records a priority set by hand in the ticket's history", async () => {
      stored(ticket);
      await updateTicketStatus({ id: "tk1", priority: "URGENT", session: manager, skipItsmFanOut: true });
      expect(mockPrisma.ticketEscalation.create).toHaveBeenCalledWith({ data: expect.objectContaining({
        ticketId: "tk1", fromStatus: "OPEN", toStatus: "OPEN", fromPriority: "NORMAL", toPriority: "URGENT", escalatedBy: "u_manager",
      }) });
    });
  });

  it("does NOT recompute SLA when resolving (IN_PROGRESS→RESOLVED) with a priority change", async () => {
    // Regression: old code keyed off the pre-transition status ("IN_PROGRESS")
    // and would reset the SLA on a ticket that is being resolved.
    mockPrisma.ticket.findUnique
      .mockResolvedValueOnce({ status: "IN_PROGRESS", teamId: "team_a", createdAt: new Date("2026-01-01T00:00:00Z") });
    const session = { userId: "u1", roles: ["admin"] as any, currentTeamId: "team_a" };
    await updateTicketStatus({ id: "tk1", status: "RESOLVED", priority: "HIGH", session, skipItsmFanOut: true });
    const data = mockPrisma.ticket.update.mock.calls[0]![0].data;
    expect(data.slaDueAt).toBeUndefined();
    expect("escalatedAt" in data).toBe(false);
  });

});
