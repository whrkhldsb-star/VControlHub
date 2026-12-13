import { beforeEach, describe, expect, it, vi } from "vitest";

const { database, groups, servers, probe } = vi.hoisted(() => ({ database: vi.fn(), groups: vi.fn(), servers: vi.fn(), probe: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { $queryRaw: database, server: { count: servers }, storageNode: { groupBy: groups } } }));
vi.mock("@/lib/storage/health", () => ({ scheduleStorageNodeHealthProbe: probe }));

import { getPublicStatus, getPublicStatusSummary } from "../platform";

const storageGroup = (healthStatus: string, total: number, checked: number) => ({ healthStatus, _count: { _all: total, lastHealthCheckAt: checked } });

describe("anonymous platform status", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    database.mockResolvedValue([{ ok: 1 }]);
  });

  it.each([["UNKNOWN", 0, "warning"], ["HEALTHY", 1, "healthy"], ["UNHEALTHY", 1, "warning"]])("agrees with the details for %s storage", async (healthStatus, checked, expected) => {
    servers.mockResolvedValue(1);
    groups.mockResolvedValue([storageGroup(healthStatus, 1, checked)]);
    const brief = await getPublicStatusSummary();
    expect(brief.summary).toEqual({ overall: expected });
    expect(brief).not.toHaveProperty("checks");
    expect(probe).not.toHaveBeenCalled();
    expect((await getPublicStatus()).summary.overall).toBe(brief.summary.overall);
    expect(probe).toHaveBeenCalledOnce();
  });

  it("tells anonymous callers only the overall state, never inventory counts or probe results", async () => {
    servers.mockResolvedValue(3);
    groups.mockResolvedValue([storageGroup("UNHEALTHY", 2, 2)]);
    const summary = await getPublicStatusSummary();
    expect(Object.keys(summary).sort()).toEqual(["generatedAt", "service", "summary"]);
    expect(JSON.stringify(summary)).not.toMatch(/storage node|probe|pending|SSH\/network|VPS instances|unhealthy/i);
  });
});

describe("platform status details", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    database.mockResolvedValue([{ ok: 1 }]);
  });

  it("reports counts without any host, connection string or credential", async () => {
    servers.mockResolvedValue(2);
    groups.mockResolvedValue([storageGroup("HEALTHY", 1, 1)]);
    const result = await getPublicStatus();
    expect(result.summary.total).toBeGreaterThan(0);
    expect(JSON.stringify(result)).not.toMatch(/DATABASE_URL|postgres:\/\/|token|private|password|secret|connection\s*string/i);
  });

  it("does not describe configured inventory as proven online", async () => {
    servers.mockResolvedValue(2);
    groups.mockResolvedValue([storageGroup("UNKNOWN", 1, 0)]);
    const result = await getPublicStatus();
    expect(result.checks.find((check) => check.id === "servers")?.message).toContain("no real-time SSH/network probing");
    expect(result.checks.find((check) => check.id === "storage")?.message).toContain("1 pending probe");
    expect(JSON.stringify(result.checks)).not.toContain("service online");
  });

  it("summarizes persisted storage probe results and downgrades unhealthy storage to a warning", async () => {
    servers.mockResolvedValue(1);
    groups.mockResolvedValue([storageGroup("HEALTHY", 1, 1), storageGroup("UNHEALTHY", 1, 1), storageGroup("UNKNOWN", 1, 0)]);
    const result = await getPublicStatus();
    const storage = result.checks.find((check) => check.id === "storage");
    expect(storage).toMatchObject({ status: "warning", params: { total: 3, healthy: 1, unhealthy: 1, unknown: 1 } });
    for (const part of ["3 storage nodes configured", "1 recently probed healthy", "1 unhealthy", "1 pending probe", "not be shown on the public status page"]) {
      expect(storage?.message).toContain(part);
    }
    expect(result.summary.overall).toBe("warning");
  });

  it("stays available with a critical database check when the database is unreachable", async () => {
    database.mockRejectedValue(new Error("connection refused"));
    servers.mockResolvedValue(1);
    groups.mockResolvedValue([storageGroup("HEALTHY", 1, 1)]);
    const result = await getPublicStatus();
    expect(result.checks.find((check) => check.id === "database")).toMatchObject({ status: "critical", messageCode: "unavailable" });
    expect(result.summary.overall).toBe("critical");
    expect((await getPublicStatusSummary()).summary).toEqual({ overall: "critical" });
  });
});
