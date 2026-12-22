import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    auditLog: { create: vi.fn() },
  },
}));

beforeEach(() => {
  vi.resetAllMocks();
  mockPrisma.$transaction.mockImplementation(run => run(mockPrisma));
});

vi.mock("@/lib/db", () => ({ prisma: mockPrisma }));

// What the queries select is proven against PostgreSQL in __tests__/search-and-customer-scope.integration.test.ts
// and src/app/api/audit/__tests__/server-visibility.integration.test.ts; here, what the service makes of the rows.
const { getAuditStats, prepareAuditExport } = await import("./service");
const { writeAuditLog } = await import("@/lib/auth/audit-log");

import type { RoleKey } from "@/lib/auth/rbac";

const member = (teamId: string) => ({ userId: "u1", roles: [] as RoleKey[], currentTeamId: teamId, permissions: ["audit:read" as const, "server:read" as const] });
const admin = (teamId: string) => ({ userId: "admin", roles: ["admin"] as RoleKey[], currentTeamId: teamId });
const group = (action: string, count: number, severity = "INFO") => ({ action, severity, count, recent: 1 });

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

describe("audit statistics", () => {
  it("[F-14] keeps every high-risk action's count beyond the top twenty, a command's only when it was of high or critical risk", async () => {
    const busy = Array.from({ length: 25 }, (_, i) => group(`busy.action.${i}`, 100 + i));
    mockPrisma.$queryRaw.mockResolvedValueOnce([
      ...busy, group("command.submit", 7), group("command.submit", 2, "WARNING"), group("command.submit", 1, "CRITICAL"),
      group("command.execute.completed", 2), group("command.execute.failed", 3, "WARNING"),
      group("server.delete", 1, "WARNING"), group("api_token.create", 1),
    ]);
    const stats = await getAuditStats(member("team-stats"));
    expect(Object.keys(stats.byAction)).toHaveLength(20);
    expect(stats.byAction).toMatchObject({ "busy.action.24": 124, "busy.action.5": 105 });
    expect(stats.byAction).not.toHaveProperty("busy.action.4");
    // uptime and rm -rf were each one "high-risk action": only the risky submissions count now.
    expect(stats.highRiskByAction).toEqual({ "command.submit": 3, "server.delete": 1, "api_token.create": 1 });
    expect(stats.bySeverity).toEqual({ INFO: busy.reduce((sum, row) => sum + row.count, 0) + 10, WARNING: 6, CRITICAL: 1 });
    expect(stats.total).toBe(stats.bySeverity.INFO! + stats.bySeverity.WARNING! + stats.bySeverity.CRITICAL!);
    expect(stats.recentCount).toBe(busy.length + 7);
  });

  it("reads a member's statistics afresh on every view and an administrator's from a minute's cache", async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([group("server.create", 1)]).mockResolvedValueOnce([group("server.create", 2)]);
    expect((await getAuditStats(member("team-fresh"))).total).toBe(1);
    // An access change between two views (a server taken away) shows on the next one.
    expect((await getAuditStats(member("team-fresh"))).total).toBe(2);
    mockPrisma.$queryRaw.mockResolvedValue([group("server.create", 3)]);
    expect((await getAuditStats(admin("team-cached"))).total).toBe(3);
    expect((await getAuditStats(admin("team-cached"))).total).toBe(3);
    expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(3);
  });
});

it.each([false, true])("probes the first omitted key before signalling truncation (%s)", async (overflow) => {
  // The snapshot reads ids only, 5,000 a page: ten full pages reach the cap, then one more key is asked for.
  const key = { id: "start", createdAt: new Date() };
  for (let i = 0; i < 10; i++) mockPrisma.$queryRaw.mockResolvedValueOnce(Array(5_000).fill(key));
  mockPrisma.$queryRaw.mockResolvedValueOnce(overflow ? [key] : []);
  const result = await prepareAuditExport({ session: member("team-export") });
  expect(result.truncated).toBe(overflow);
  expect(result.count).toBe(50_000);
  expect(mockPrisma.$queryRaw.mock.lastCall![0].values.at(-1)).toBe(1);
  expect(mockPrisma.$transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ isolationLevel: "RepeatableRead" }));
});
