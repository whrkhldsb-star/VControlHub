// @vitest-environment node
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { getJobBacklogMetrics } from "../metrics";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("job backlog snapshot", () => {
  const now = new Date("2026-09-15T14:00:00Z");
  const hourAgo = new Date(+now - 3_600_000);
  const old = new Date(+hourAgo - 1);
  const future = new Date(+now + 1);
  const customer: TeamSession = { userId: "reader", roles: ["viewer"], currentTeamId: "active" };

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.createMany({ data: ["active", "another", "archived"].map(id => ({
      id, slug: id, name: id, deletedAt: id === "archived" ? now : null,
    })) });
    const job = { type: "backup.create", teamId: "active", payload: {}, title: "backup" };
    await prisma.job.createMany({ data: [
      { ...job, availableAt: old },
      { ...job, availableAt: now },
      { ...job, availableAt: future },
      { ...job, status: "RUNNING", leaseExpiresAt: now },
      { ...job, status: "RUNNING", leaseExpiresAt: old },
      { ...job, status: "COMPLETED", completedAt: hourAgo },
      { ...job, status: "COMPLETED", completedAt: old },
      { ...job, status: "FAILED", completedAt: now },
      { ...job, status: "FAILED", completedAt: future },
      { ...job, status: "CANCELLED", completedAt: now, type: "only-cancelled" },
      { ...job, teamId: "archived", status: "FAILED", completedAt: now },
      { ...job, teamId: null, availableAt: future },
      ...Array.from({ length: 25 }, (_, index) => ({
        ...job, teamId: "another", type: `other-${index}`, availableAt: now,
      })),
    ] });
  });
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now }); });
  afterEach(() => { vi.useRealTimers(); });

  it("splits due work from future retries and counts terminal outcomes in the inclusive last hour", async () => {
    expect(await getJobBacklogMetrics(customer)).toEqual({
      pending: 3, ready: 2, scheduled: 1, oldestPendingMs: 3_600_001, oldestReadyMs: 3_600_001,
      running: 2, expiredLease: 1, failed: 2, completed: 2, cancelled: 1, total: 10,
      completedLastHour: 1, failedLastHour: 1,
      byType: [{ type: "backup.create", pending: 3, running: 2, failed: 2 }],
    });
  });

  it("keeps totals independent of the top twenty and excludes archived rows for workers and administrators", async () => {
    const admin: TeamSession = { ...customer, roles: ["admin"], currentTeamId: null };
    const metrics = await getJobBacklogMetrics(admin);
    expect(metrics).toMatchObject({ total: 36, pending: 29, ready: 27, scheduled: 2, failedLastHour: 1 });
    expect(metrics.byType).toHaveLength(20);
    expect(metrics.byType[0]).toEqual({ type: "backup.create", pending: 4, running: 2, failed: 2 });
    expect(await getJobBacklogMetrics()).toEqual(metrics);
    expect(await getJobBacklogMetrics({ ...admin, currentTeamId: "another" })).toMatchObject({ total: 25 });
  });

  it.each(["archived", null])("returns an empty snapshot for a viewer with customer %s", async (currentTeamId) => {
    expect(await getJobBacklogMetrics({ ...customer, currentTeamId })).toMatchObject({
      total: 0, oldestPendingMs: null, oldestReadyMs: null, byType: [], failedLastHour: 0,
    });
  });
});
