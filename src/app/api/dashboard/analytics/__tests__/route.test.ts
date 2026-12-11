import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    requireApiSession: vi.fn(),
    sessionHasPermission: vi.fn(),
    hourlyServerUsage: vi.fn(),
    dailyAuditActivity: vi.fn(),
    getStorageAccessCapabilities: vi.fn<typeof import("@/lib/storage/access-control").getStorageAccessCapabilities>(),
    prisma: {
      server: { findMany: vi.fn() },
      $queryRaw: vi.fn<(...args: Parameters<typeof Prisma.sql>) => Promise<unknown[]>>(),
      imageUpload: { findMany: vi.fn() },
    },
  },
}));

vi.mock("@/lib/auth/api-session", () => ({ requireApiSession: mocks.requireApiSession ,
  isSessionPayload: (value: unknown) => Boolean(value),
}));
vi.mock("@/lib/auth/authorization", () => ({ sessionHasPermission: mocks.sessionHasPermission }));
vi.mock(import("@/lib/storage/access-control"), async (importOriginal) => ({
  ...await importOriginal(), // Use the real getStorageAccessCapabilityKey for batched decisions.
  getStorageAccessCapabilities: mocks.getStorageAccessCapabilities,
}));
vi.mock("@/lib/db", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/logging", () => ({ createLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }) }));
// The grouped statements themselves run against PostgreSQL in
// src/lib/dashboard/__tests__/analytics-queries.integration.test.ts; here: what the route asks them for.
vi.mock("@/lib/dashboard/analytics-queries", () => ({
  hourlyServerUsage: mocks.hourlyServerUsage,
  dailyAuditActivity: mocks.dailyAuditActivity,
}));

const route = await import("../route");

const session = { userId: "u1", username: "viewer", roles: ["viewer"], currentTeamId: "team_a" };
const readable = { canRead: true, canWrite: false, canDelete: false };
const denied = { ...readable, canRead: false };

function downloadQuery() {
  expect(mocks.prisma.$queryRaw).toHaveBeenCalledTimes(1);
  return Prisma.sql(...mocks.prisma.$queryRaw.mock.calls[0]!);
}

describe("/api/dashboard/analytics", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiSession.mockResolvedValue(session);
    mocks.sessionHasPermission.mockReturnValue(false);
    mocks.hourlyServerUsage.mockResolvedValue([]);
    mocks.dailyAuditActivity.mockResolvedValue([]);
    mocks.prisma.server.findMany.mockResolvedValue([]);
    mocks.prisma.$queryRaw.mockResolvedValue([]);
    mocks.getStorageAccessCapabilities.mockResolvedValue(new Map());
    mocks.prisma.imageUpload.findMany.mockResolvedValue([]);
  });

  it("returns the hourly usage of the last day and the audit activity of the last thirty", async () => {
    mocks.sessionHasPermission.mockImplementation((_session, permission: string) => permission === "server:read" || permission === "audit:read");
    mocks.hourlyServerUsage.mockResolvedValue([{ time: "2026-08-01T10:00:00.000Z", cpu: 60, memory: 40, disk: 20 }]);
    mocks.dailyAuditActivity.mockResolvedValue([{ date: "2026-08-01", total: 5001, actions: { login: 5000, logout: 1 } }]);
    const before = Date.now();

    const body = await (await route.GET(new Request("http://local/api/dashboard/analytics?type=all"))).json();

    expect(body.servers).toEqual([{ time: "2026-08-01T10:00:00.000Z", cpu: 60, memory: 40, disk: 20 }]);
    expect(body.audit).toEqual([{ date: "2026-08-01", total: 5001, actions: { login: 5000, logout: 1 } }]);
    const [serversSince] = mocks.hourlyServerUsage.mock.calls[0]!;
    const [auditSince] = mocks.dailyAuditActivity.mock.calls[0]!;
    const DAY = 24 * 60 * 60 * 1000;
    expect(before - (serversSince as Date).getTime()).toBeGreaterThanOrEqual(DAY - 5_000);
    expect(before - (serversSince as Date).getTime()).toBeLessThanOrEqual(DAY + 5_000);
    expect(before - (auditSince as Date).getTime()).toBeGreaterThanOrEqual(30 * DAY - 5_000);
    expect(before - (auditSince as Date).getTime()).toBeLessThanOrEqual(30 * DAY + 5_000);
  });

  it("rejects audit analytics when the session lacks audit:read", async () => {
    const response = await route.GET(new Request("http://local/api/dashboard/analytics?type=audit"));

    expect(response.status).toBe(403);
    expect(mocks.dailyAuditActivity).not.toHaveBeenCalled();
  });

  it("filters all analytics to the domains the session may read", async () => {
    mocks.sessionHasPermission.mockImplementation((_session, permission: string) => permission === "server:read");

    const response = await route.GET(new Request("http://local/api/dashboard/analytics?type=all"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toHaveProperty("servers");
    expect(body).not.toHaveProperty("audit");
    expect(body).not.toHaveProperty("downloads");
    expect(body).not.toHaveProperty("imageBed");
    expect(mocks.hourlyServerUsage).toHaveBeenCalled();
    expect(mocks.dailyAuditActivity).not.toHaveBeenCalled();
    expect(mocks.prisma.$queryRaw).not.toHaveBeenCalled();
    expect(mocks.getStorageAccessCapabilities).not.toHaveBeenCalled();
  });

  it("reads the usage of the servers the strict server filter allows, and downloads/audit/image-bed by teamId", async () => {
    mocks.sessionHasPermission.mockImplementation(
      (_session, permission: string) =>
        permission === "server:read" ||
        permission === "storage:read" ||
        permission === "audit:read" ||
        permission === "image:read",
    );
    mocks.requireApiSession.mockResolvedValue({
      ...session,
      currentTeamId: "team_a",
      roles: ["viewer"],
    });
    mocks.prisma.server.findMany.mockResolvedValue([{ id: "srv_1" }, { id: "srv_2" }]);

    const response = await route.GET(new Request("http://local/api/dashboard/analytics?type=all"));
    expect(response.status).toBe(200);

    // Metric snapshots follow their Server security root, including its
    // per-user access rule, rather than trusting the snapshot's teamId alone.
    expect(mocks.prisma.server.findMany).toHaveBeenCalledWith({
      where: {
        AND: [
          { teamId: "team_a" },
          expect.objectContaining({ team: { deletedAt: null }, OR: expect.arrayContaining([
            { userAccess: { none: { userId: "u1" } } },
            { userAccess: { some: { userId: "u1", canRead: true } } },
          ]) }),
        ],
      },
      select: { id: true },
    });
    expect(mocks.hourlyServerUsage).toHaveBeenCalledWith(expect.any(Date), ["srv_1", "srv_2"]);
    expect(mocks.dailyAuditActivity).toHaveBeenCalledWith(expect.any(Date), "team_a");
    const downloads = downloadQuery();
    expect(downloads.sql).toContain('d."teamId" = ?');
    expect(downloads.sql).toContain('s."teamId" = ?');
    expect(downloads.sql).toContain('a."canRead" = true');
    expect(downloads.values).toEqual(expect.arrayContaining([session.currentTeamId, session.userId]));
    expect(mocks.prisma.imageUpload.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ teamId: "team_a", team: { deletedAt: null }, userId: "u1" }),
      }),
    );
  });

  it("reads every customer's servers and audit rows for an administrator viewing all customers", async () => {
    mocks.sessionHasPermission.mockReturnValue(true);
    mocks.requireApiSession.mockResolvedValue({ ...session, roles: ["admin"], currentTeamId: null });

    const response = await route.GET(new Request("http://local/api/dashboard/analytics?type=all"));

    expect(response.status).toBe(200);
    expect(mocks.prisma.server.findMany).not.toHaveBeenCalled();
    expect(mocks.hourlyServerUsage).toHaveBeenCalledWith(expect.any(Date), null);
    expect(mocks.dailyAuditActivity).toHaveBeenCalledWith(expect.any(Date), null);
    const downloads = downloadQuery();
    expect(downloads.sql).toContain('owner.id = d."teamId" AND owner."deletedAt" IS NOT NULL');
    expect(downloads.sql).toContain('t.id = s."teamId" AND t."deletedAt" IS NOT NULL');
    expect(downloads.sql).not.toMatch(/(?:d|s)\."teamId" = \?|user_server_access/);
    const { where } = mocks.prisma.imageUpload.findMany.mock.calls[0]![0];
    expect(where).toMatchObject({ team: { isNot: { deletedAt: { not: null } } } });
    expect(where).not.toHaveProperty("teamId");
    expect(where).not.toHaveProperty("userId");
  });

  it.each([
    { permissions: ["storage:read"], status: 403, allOwners: false },
    { permissions: ["image:read"], status: 200, allOwners: false },
    { permissions: ["image:read", "media:manage"], status: 200, allOwners: true },
    { permissions: ["image:read", "team:manage"], status: 200, allOwners: true },
  ])("limits private image counts to the image library scope for $permissions", async ({ permissions, status, allOwners }) => {
    mocks.sessionHasPermission.mockImplementation((_session, permission: string) => permissions.includes(permission));
    mocks.requireApiSession.mockResolvedValue({ ...session, currentTeamId: "team_a" });
    const response = await route.GET(new Request("http://local/api/dashboard/analytics?type=image-bed"));
    expect(response.status).toBe(status);
    if (status === 403) {
      expect(mocks.prisma.imageUpload.findMany).not.toHaveBeenCalled();
    } else {
      const { where } = mocks.prisma.imageUpload.findMany.mock.calls[0]![0];
      expect(where).toMatchObject({ teamId: "team_a", OR: [{ teamId: null }, { team: { deletedAt: null } }] });
      expect(where.userId).toBe(allOwners ? undefined : session.userId);
    }
  });

  it("reads nothing for an account with no customer selected", async () => {
    mocks.sessionHasPermission.mockReturnValue(true);
    mocks.requireApiSession.mockResolvedValue({ ...session, roles: ["viewer"], currentTeamId: null });

    const response = await route.GET(new Request("http://local/api/dashboard/analytics?type=all"));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ servers: [], audit: [], downloads: [], imageBed: [] });
    expect(mocks.prisma.server.findMany.mock.calls[0]![0].where).toMatchObject({ AND: { id: { in: [] } } });
    expect(mocks.hourlyServerUsage).toHaveBeenCalledWith(expect.any(Date), []);
    expect(mocks.dailyAuditActivity).not.toHaveBeenCalled();
    expect(downloadQuery().sql).toMatch(/\bFALSE\b[\s\S]*\bAND\s*\(FALSE\)/);
    expect(mocks.prisma.imageUpload.findMany.mock.calls[0]![0].where).toMatchObject({ id: { in: [] } });
  });

  it("adds readable download group counts by application-time day, oldest first", async () => {
    mocks.sessionHasPermission.mockImplementation((_session, permission: string) => permission === "storage:read");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-08-03T00:00:00Z"));
    const drive = { id: "direct", basePath: "/data" };
    mocks.prisma.$queryRaw.mockResolvedValueOnce([
      { ...drive, targetPath: "/data/public", day: "2026-08-02", status: "COMPLETED", count: 5 },
      { ...drive, targetPath: "/data/public", day: "2026-08-01", status: "FAILED", count: 2 },
      { ...drive, targetPath: "/data/shared", day: "2026-08-02", status: "COMPLETED", count: 3 },
      { ...drive, targetPath: "/data/private", day: "2026-08-01", status: "FAILED", count: 70 },
    ]);
    mocks.getStorageAccessCapabilities.mockResolvedValueOnce(new Map([
      ["direct:public", readable], ["direct:shared", readable], ["direct:private", denied],
    ]));

    const body = await (await route.GET(new Request("http://local/api/dashboard/analytics?type=downloads"))).json();

    expect(downloadQuery().values).toEqual(expect.arrayContaining(["Asia/Shanghai", new Date("2026-07-27T00:00:00Z")]));
    expect(body.downloads).toEqual([
      { date: "2026-08-01", completed: 0, failed: 2, running: 0, pending: 0 },
      { date: "2026-08-02", completed: 8, failed: 0, running: 0, pending: 0 },
    ]);
  });

  it("checks direct and agent drive targets in one batch before counting downloads", async () => {
    mocks.sessionHasPermission.mockImplementation((_session, permission: string) => permission === "storage:read");
    const day = "2026-08-01";
    mocks.prisma.$queryRaw.mockResolvedValueOnce([
      { id: "direct", basePath: "/data", targetPath: "/data/project", day, status: "PENDING", count: 100 },
      { id: "agent", basePath: "/mnt/drive", targetPath: "/mnt/drive/project", day, status: "PENDING", count: 4 },
      { id: "agent", basePath: "/mnt/drive", targetPath: "/mnt/drive/ungranted", day, status: "RUNNING", count: 2 },
    ]);
    mocks.getStorageAccessCapabilities.mockResolvedValueOnce(new Map([["direct:project", denied], ["agent:project", readable]]));

    const body = await (await route.GET(new Request("http://local/api/dashboard/analytics?type=downloads"))).json();

    expect(mocks.getStorageAccessCapabilities).toHaveBeenCalledTimes(1);
    expect(mocks.getStorageAccessCapabilities).toHaveBeenCalledWith({ session, targets: [
      { storageNodeId: "direct", relativePath: "project" },
      { storageNodeId: "agent", relativePath: "project" },
      { storageNodeId: "agent", relativePath: "ungranted" },
    ] });
    expect(body.downloads).toEqual([{ date: day, pending: 4, running: 0, completed: 0, failed: 0 }]);
  });
});
