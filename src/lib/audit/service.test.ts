import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    $transaction: vi.fn(),
    auditLog: {
      create: vi.fn(),
      findMany: vi.fn(), findFirst: vi.fn(),
      count: vi.fn(),
      groupBy: vi.fn(),
    },
  },
}));

beforeEach(() => { mockPrisma.$transaction.mockImplementation(run => run(mockPrisma)); });

vi.mock("@/lib/db", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/auth/authorization", () => ({
  sessionHasPermission: vi.fn((session: { roles?: string[] }, perm: string) => {
    if (perm === "team:manage") {
      return Array.isArray(session.roles) && session.roles.includes("admin");
    }
    return false;
  }),
}));

const { AUDIT_DETAIL_SEARCH_KEYS, listAuditLogs, getAuditStats, prepareAuditExport } = await import("./service");
const { writeAuditLog } = await import("@/lib/auth/audit-log");

/** The detail fields the search box reads too (an address, a server, a file), each case-insensitively. */
const detailMatches = (literal: string) => AUDIT_DETAIL_SEARCH_KEYS.map((key) => ({ detail: { path: [key], string_contains: literal, mode: "insensitive" } }));

import type { RoleKey } from "@/lib/auth/rbac";

const teamUser = { userId: "u1", roles: ["operator"] as RoleKey[], currentTeamId: "team_a" };
const adminUser = { userId: "admin", roles: ["admin"] as RoleKey[], currentTeamId: "team_a" };

describe("writeAuditLog", () => {
  it("stores user-typed text that holds U+0000, which jsonb cannot", async () => {
    mockPrisma.auditLog.create.mockResolvedValue({});
    await writeAuditLog({ actorType: "USER", action: "login.failed", detail: { username: "ab\u0000cd", nested: { note: ["x\u0000"] } } });
    expect(mockPrisma.auditLog.create.mock.calls[0]![0].data.detail).toEqual({ username: "ab\uFFFDcd", nested: { note: ["x\uFFFD"] } });
  });

  it("normalizes nested integer fields before writing the JSON column", async () => {
    const detail = { bytes: [BigInt(-7), BigInt("9007199254740993")], nested: { label: "x\u0000" } };
    await writeAuditLog({ actorType: "SYSTEM", action: "system.export", detail });
    expect(mockPrisma.auditLog.create.mock.lastCall![0].data.detail).toEqual({
      bytes: [-7, "9007199254740993"], nested: { label: "x\uFFFD" },
    });
  });
});

describe("listAuditLogs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.auditLog.findMany.mockResolvedValue([]);
    mockPrisma.auditLog.count.mockResolvedValue(0);
  });

  it("escapes literal search terms in both action and actor fields", async () => {
    await listAuditLogs({ search: "srv_a%" });
    const { where } = mockPrisma.auditLog.findMany.mock.calls[0]![0];
    const match = { contains: "srv\\_a\\%", mode: "insensitive" };
    // An address, a server or a file name is matched in the detail too, escaped the same way.
    expect(where.OR).toEqual([{ action: match }, { actor: { is: { OR: [{ username: match }, { displayName: match }] } } }, ...detailMatches("srv\\_a\\%")]);
  });

  it("uses PostgreSQL-compatible case-insensitive search filters without querying enum fields for arbitrary terms", async () => {
    await listAuditLogs({ search: "login" });

    const where = mockPrisma.auditLog.findMany.mock.calls[0]?.[0]?.where;
    expect(where).toEqual({
      OR: [
        { action: { contains: "login", mode: "insensitive" } },
        {
          actor: {
            is: {
              OR: [
                { username: { contains: "login", mode: "insensitive" } },
                { displayName: { contains: "login", mode: "insensitive" } },
              ],
            },
          },
        },
        ...detailMatches("login"),
      ],
    });
    expect(mockPrisma.auditLog.count).toHaveBeenCalledWith({ where });
  });

  it("adds an exact actorType filter only when the search term is a valid ActorType enum value", async () => {
    await listAuditLogs({ search: "system" });

    const where = mockPrisma.auditLog.findMany.mock.calls[0]?.[0]?.where;
    expect(where.OR).toContainEqual({ actorType: "SYSTEM" });
  });

  it("AND-composes teamWhere with search for non-admin sessions", async () => {
    await listAuditLogs({ search: "login", session: teamUser });

    const where = mockPrisma.auditLog.findMany.mock.calls[0]?.[0]?.where;
    expect(where).toEqual({
      AND: [
        { teamId: "team_a" },
        {
          OR: [
            { action: { contains: "login", mode: "insensitive" } },
            {
              actor: {
                is: {
                  OR: [
                    { username: { contains: "login", mode: "insensitive" } },
                    { displayName: { contains: "login", mode: "insensitive" } },
                  ],
                },
              },
            },
            ...detailMatches("login"),
          ],
        },
      ],
    });
  });

  it("does not apply a customer filter for administrators viewing all customers", async () => {
    await listAuditLogs({ session: { ...adminUser, currentTeamId: null } });

    const where = mockPrisma.auditLog.findMany.mock.calls[0]?.[0]?.where;
    expect(where).toEqual({});
  });

  it("scopes administrators to the customer they selected", async () => {
    await listAuditLogs({ session: adminUser });

    const where = mockPrisma.auditLog.findMany.mock.calls[0]?.[0]?.where;
    expect(where).toEqual({ teamId: adminUser.currentTeamId });
  });
});

describe("prepareAuditExport", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.auditLog.findMany.mockResolvedValue([]);
  });

  it("scopes export with teamWhere for non-admin sessions", async () => {
    await prepareAuditExport({ session: teamUser });
    expect(mockPrisma.auditLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { teamId: "team_a" },
      }),
    );
  });
});

describe("getAuditStats", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.auditLog.count.mockResolvedValue(0);
    mockPrisma.auditLog.groupBy.mockResolvedValue([]);
  });

  it("scopes stats queries with teamWhere for non-admin sessions", async () => {
    await getAuditStats(teamUser);
    expect(mockPrisma.auditLog.count).toHaveBeenCalledWith({
      where: { teamId: "team_a" },
    });
    expect(mockPrisma.auditLog.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { teamId: "team_a" },
      }),
    );
  });
});

it("groups terminal command execution events with historical bare actions and filters the same family", async () => {
  mockPrisma.auditLog.groupBy.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce(
    ["command.execute", "command.execute.completed", "command.execute.failed", "command.execute.cancelled"].map(action => ({ action, _count: 1 })));
  expect((await getAuditStats({ ...teamUser, currentTeamId: "stats-family" })).highRiskByAction).toEqual({ "command.execute": 4 });
  await listAuditLogs({ action: "command.execute" });
  expect(mockPrisma.auditLog.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
    where: { OR: [{ action: "command.execute" }, { action: { startsWith: "command.execute." } }] },
  }));
});

it.each([false, true])("probes the first omitted key before signalling truncation (%s)", async (overflow) => {
  // The snapshot reads ids only, 5,000 a page: ten full pages reach the cap, then one more key is asked for.
  const key = { id: "start", createdAt: new Date() };
  for (let i = 0; i < 10; i++) mockPrisma.auditLog.findMany.mockResolvedValueOnce(Array(5_000).fill(key));
  mockPrisma.auditLog.findMany.mockResolvedValueOnce(overflow ? [key] : []);
  const result = await prepareAuditExport({ session: teamUser });
  expect(result.truncated).toBe(overflow);
  expect(result.count).toBe(50_000);
  expect(mockPrisma.auditLog.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ take: 1, select: { id: true, createdAt: true } }));
  expect(mockPrisma.$transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ isolationLevel: "RepeatableRead" }));
});
