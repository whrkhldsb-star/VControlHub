import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    auditLog: { create: vi.fn() },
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

describe("query boundaries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.$queryRaw.mockImplementation(async query => query.text.includes("AS total") ? [{ total: 0 }] : []);
  });

  it("binds literal search terms for the action, actor and every searchable detail in list and count", async () => {
    await listAuditLogs({ search: "srv_a%", session: teamUser });
    expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(2);
    for (const [query] of mockPrisma.$queryRaw.mock.calls) {
      expect(query.values).toEqual(expect.arrayContaining(["team_a", ...AUDIT_DETAIL_SEARCH_KEYS]));
      expect(query.values.filter((v: unknown) => v === "%srv\\_a\\%%")).toHaveLength(AUDIT_DETAIL_SEARCH_KEYS.length + 3);
      expect(query.text).not.toContain("srv_a%");
      expect(query.text).not.toContain('::"ActorType"');
    }
  });

  it("adds an exact actor type only for a valid enum value", async () => {
    await listAuditLogs({ search: "system" });
    expect(mockPrisma.$queryRaw.mock.calls[0]![0].values).toContain("SYSTEM");
  });

  it("keeps selected customer scope on all reads and lifts it for all customers", async () => {
    await listAuditLogs({ session: { ...adminUser, currentTeamId: null } });
    expect(mockPrisma.$queryRaw.mock.calls[0]![0].text).not.toContain('l."teamId"');
    mockPrisma.$queryRaw.mockClear();
    await listAuditLogs({ session: adminUser });
    await prepareAuditExport({ session: teamUser });
    await getAuditStats(teamUser);
    expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(4);
    for (const [query] of mockPrisma.$queryRaw.mock.calls) expect(query.values).toContain("team_a");
  });

  it("groups terminal command execution events with historical bare actions and filters the same family", async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce(
      ["command.execute", "command.execute.completed", "command.execute.failed", "command.execute.cancelled"]
        .map(action => ({ action, severity: "INFO", count: 1, recent: 1 })));
    expect((await getAuditStats(teamUser)).highRiskByAction).toEqual({ "command.execute": 4 });
    await listAuditLogs({ action: "command.execute" });
    expect(mockPrisma.$queryRaw.mock.lastCall![0].values).toEqual(["command.execute", "command.execute.%"]);
  });
});

it.each([false, true])("probes the first omitted key before signalling truncation (%s)", async (overflow) => {
  // The snapshot reads ids only, 5,000 a page: ten full pages reach the cap, then one more key is asked for.
  const key = { id: "start", createdAt: new Date() };
  for (let i = 0; i < 10; i++) mockPrisma.$queryRaw.mockResolvedValueOnce(Array(5_000).fill(key));
  mockPrisma.$queryRaw.mockResolvedValueOnce(overflow ? [key] : []);
  const result = await prepareAuditExport({ session: teamUser });
  expect(result.truncated).toBe(overflow);
  expect(result.count).toBe(50_000);
  expect(mockPrisma.$queryRaw.mock.lastCall![0].values.at(-1)).toBe(1);
  expect(mockPrisma.$transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ isolationLevel: "RepeatableRead" }));
});
