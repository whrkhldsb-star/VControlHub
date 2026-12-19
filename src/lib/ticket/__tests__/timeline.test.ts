import { beforeEach, describe, expect, it, vi } from "vitest";

const { prismaMock } = vi.hoisted(() => ({
  prismaMock: {
    $queryRaw: vi.fn(),
    ticket: {
      findUnique: vi.fn(),
      update: vi.fn(),
      findMany: vi.fn(),
    },
    ticketEscalation: { createMany: vi.fn(), findFirst: vi.fn() },
    commandRequest: { findUnique: vi.fn(), findFirst: vi.fn() },
    server: { findUnique: vi.fn(), findMany: vi.fn() },
  },
}));

Object.assign(prismaMock, { $transaction: (fn: (tx: unknown) => unknown) => fn(prismaMock) });
vi.mock("@/lib/db", () => ({ prisma: prismaMock }));

import { getTicketTimeline, linkTicketCommand, linkTicketServer, listTicketsForCommand } from "../timeline";

describe("ticket timeline", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("preserves the initial server link of a ticket created before link history", async () => {
    const createdAt = new Date("2026-07-01T10:00:00Z");
    prismaMock.ticket.findUnique.mockResolvedValue({ id: "tk", createdAt, relatedServerId: "a", comments: [], escalations: [] });
    prismaMock.server.findMany.mockResolvedValue([{ id: "a", name: "Alpha" }]);
    const timeline = await getTicketTimeline("tk");
    expect(timeline.events.filter(e => e.type === "ticket.linked_server")).toEqual([
      expect.objectContaining({ at: createdAt.toISOString(), meta: { serverId: "a", serverName: "Alpha" } }),
    ]);
  });

  it("does not invent a second close when the original status change is on an older page", async () => {
    const createdAt = new Date("2026-07-01T10:00:00Z");
    const comments = Array.from({ length: 201 }, (_, i) => ({ id: String(i), createdAt, body: "comment" }));
    prismaMock.ticket.findUnique.mockResolvedValue({ id: "tk", createdAt, closedAt: createdAt, comments, escalations: [] });
    prismaMock.ticketEscalation.findFirst.mockResolvedValueOnce({ id: "close" });
    const timeline = await getTicketTimeline("tk");
    expect(timeline.nextCursor).toBeTruthy();
    expect(timeline.events.some(e => e.type === "ticket.closed")).toBe(false);
  });

  it("uses the server named by each event without backdating the current link", async () => {
    const createdAt = new Date("2026-07-01T10:00:00Z");
    prismaMock.ticket.findUnique.mockResolvedValue({
      id: "tk", createdAt, comments: [], relatedServerId: "b", creator: null,
      escalations: ["Linked server a", "Unlinked server a", "Linked server b"].map((reason, i) => ({
        id: String(i), createdAt: new Date(createdAt.getTime() + i + 1), reason,
      })),
    });
    prismaMock.server.findMany.mockResolvedValue([{ id: "a", name: "Alpha" }, { id: "b", name: "Beta" }]);
    const timeline = await getTicketTimeline("tk");
    expect(timeline.events.filter(e => e.type === "ticket.linked_server").map(e => [e.meta?.serverName, e.meta?.unlinked]))
      .toEqual([["Alpha", false], ["Alpha", true], ["Beta", false]]);
  });

  it("merges ticket and command events chronologically", async () => {
    const t0 = new Date("2026-07-01T10:00:00Z");
    const t1 = new Date("2026-07-01T10:05:00Z");
    const t2 = new Date("2026-07-01T10:10:00Z");
    prismaMock.ticket.findUnique.mockResolvedValue({
      id: "tk1",
      title: "Need restart",
      status: "IN_PROGRESS",
      priority: "HIGH",
      createdAt: t0,
      closedAt: null,
      relatedServerId: null,
      relatedCommandId: "cmd1",
      creator: { username: "alice", displayName: "Alice" },
      assignee: null,
      comments: [
        {
          id: "c1",
          body: "please approve",
          createdAt: t1,
          author: { username: "alice", displayName: "Alice" },
        },
      ],
      escalations: [],
    });
    prismaMock.commandRequest.findUnique.mockResolvedValue({
      id: "cmd1",
      title: "restart nginx",
      command: "systemctl restart nginx",
      status: "COMPLETED",
      createdAt: t0,
      updatedAt: t2,
      requester: { username: "bob", displayName: null },
      approvals: [
        {
          id: "a1",
          approved: true,
          comment: "ok",
          createdAt: t1,
          approver: { username: "admin", displayName: "Admin" },
        },
      ],
      executionLogs: [
        { id: "l1", summary: "started", createdAt: t1, serverId: "s1" },
      ],
      targets: [
        {
          id: "tg1",
          serverId: "s1",
          status: "COMPLETED",
          exitCode: 0,
          stdout: "ok",
          stderr: null,
          startedAt: t1,
          finishedAt: t2,
          server: { id: "s1", name: "edge", host: "1.2.3.4" },
        },
      ],
    });
    prismaMock.ticket.findMany.mockResolvedValue([]);

    const result = await getTicketTimeline("tk1");
    expect(result.events.length).toBeGreaterThan(3);
    const times = result.events.map((e) => new Date(e.at).getTime());
    expect([...times].sort((a, b) => a - b)).toEqual(times);
    expect(result.related.command?.id).toBe("cmd1");
    expect(result.events.some((e) => e.type === "command.approval")).toBe(true);
    expect(result.events.some((e) => e.type === "ticket.comment")).toBe(true);
  });

  it("links command and writes escalation audit", async () => {
    prismaMock.ticket.findUnique.mockResolvedValue({
      id: "tk1",
      relatedCommandId: null,
      status: "OPEN",
    });
    prismaMock.commandRequest.findFirst.mockResolvedValue({
      id: "cmd9",
      title: "x",
      status: "PENDING_APPROVAL",
    });
    prismaMock.ticket.update.mockResolvedValue({ id: "tk1", relatedCommandId: "cmd9" });
    prismaMock.ticketEscalation.createMany.mockResolvedValue({});

    await linkTicketCommand({
      ticketId: "tk1",
      commandRequestId: "cmd9",
      actorId: "u1",
    });
    expect(prismaMock.ticket.update).toHaveBeenCalledWith({
      where: { id: "tk1" },
      data: { relatedCommandId: "cmd9" },
    });
    expect(prismaMock.ticketEscalation.createMany).toHaveBeenCalled();
  });

  it("forbids server and command link mutations when session lacks server:read or command:read", async () => {
    prismaMock.ticket.findUnique.mockResolvedValue({
      id: "tk1",
      teamId: "team_1",
      relatedServerId: null,
      relatedCommandId: null,
      status: "OPEN",
    });
    const sessionWithoutResourceReads = {
      userId: "u_mgr",
      roles: [],
      currentTeamId: "team_1",
      permissions: ["ticket:read" as const, "ticket:manage" as const],
    };

    await expect(
      linkTicketServer({
        ticketId: "tk1",
        serverId: "srv1",
        actorId: "u_mgr",
        session: sessionWithoutResourceReads,
      }),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      linkTicketCommand({
        ticketId: "tk1",
        commandRequestId: "cmd1",
        actorId: "u_mgr",
        session: sessionWithoutResourceReads,
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(prismaMock.ticket.update).not.toHaveBeenCalled();
  });
});

describe("tickets linked to a command respect who may see them", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.ticket.findMany.mockResolvedValue([]);
  });

  it("lists only the caller's own tickets unless they may manage tickets", async () => {
    // The customer boundary alone let a viewer read other people's ticket titles through a command.
    const viewer = { userId: "u_viewer", roles: ["viewer" as const], currentTeamId: "team_1", permissions: ["ticket:read" as const, "command:read" as const] };
    await listTicketsForCommand("cmd_1", viewer);
    const where = prismaMock.ticket.findMany.mock.calls[0]![0].where;
    expect(JSON.stringify(where)).toContain('"createdBy":"u_viewer"');
    expect(JSON.stringify(where)).toContain('"assigneeId":"u_viewer"');

    prismaMock.ticket.findMany.mockClear();
    await listTicketsForCommand("cmd_1", { ...viewer, userId: "u_manager", permissions: ["ticket:read" as const, "ticket:manage" as const] });
    expect(JSON.stringify(prismaMock.ticket.findMany.mock.calls[0]![0].where)).not.toContain("u_manager");
  });
});
