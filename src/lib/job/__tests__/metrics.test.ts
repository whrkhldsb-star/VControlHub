import { describe, expect, it, vi } from "vitest";

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { $queryRaw: query } }));

import { getJobBacklogMetrics } from "../metrics";

const empty = {
  type: null, pending: 0, ready: 0, running: 0, expiredLease: 0, failed: 0, completed: 0, cancelled: 0,
  completedLastHour: 0, failedLastHour: 0, firstPendingAt: null,
};

describe("getJobBacklogMetrics", () => {
  it("keeps subset counts out of the total and exposes only active or failed types", async () => {
    const firstPendingAt = new Date(Date.now() - 30_000);
    const active = { ...empty, pending: 5, ready: 3, running: 2, expiredLease: 1, failed: 3, failedLastHour: 2, firstPendingAt };
    const past = { ...empty, completed: 100, cancelled: 7, completedLastHour: 11 };
    query.mockResolvedValueOnce([
      { ...active, completed: 100, cancelled: 7, completedLastHour: 11 },
      { ...active, type: "backup.create" },
      { ...past, type: "past" },
    ]);

    const metrics = await getJobBacklogMetrics();
    expect(query).toHaveBeenCalledOnce();
    expect(metrics).toMatchObject({
      pending: 5, ready: 3, scheduled: 2, running: 2, expiredLease: 1, failed: 3, completed: 100, cancelled: 7,
      failedLastHour: 2, completedLastHour: 11, total: 117,
    });
    expect(metrics.oldestPendingMs).toBeGreaterThanOrEqual(30_000);
    expect(metrics.oldestReadyMs).toBe(metrics.oldestPendingMs);
    expect(metrics.byType).toEqual([{ type: "backup.create", pending: 5, running: 2, failed: 3 }]);
  });

  it("preserves the zero pending age for a future job without reporting any ready work", async () => {
    query.mockResolvedValueOnce([{ ...empty, pending: 1, firstPendingAt: new Date(Date.now() + 60_000) }]);
    expect(await getJobBacklogMetrics()).toMatchObject({
      scheduled: 1, ready: 0, oldestPendingMs: 0, oldestReadyMs: null,
    });
  });

  it("returns null ages for an empty queue", async () => {
    query.mockResolvedValueOnce([empty]);
    expect(await getJobBacklogMetrics()).toMatchObject({
      pending: 0, total: 0, oldestPendingMs: null, oldestReadyMs: null, byType: [],
    });
  });
});
