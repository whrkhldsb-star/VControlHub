import { beforeEach, describe, expect, it, vi } from "vitest";

const { findManyMock } = vi.hoisted(() => ({ findManyMock: vi.fn() }));

vi.mock("@/lib/db", () => ({
  prisma: { workerRuntime: { findMany: findManyMock } },
}));

vi.mock("@/lib/workers/definitions", () => ({
  getWorkerDefinitions: () => [
    { id: "backup", label: "Backup", jobType: "backup.create" },
    { id: "scheduled-task", label: "Scheduled task", jobType: "scheduled-task.tick" },
  ],
}));

import { getWorkerRuntimeHealth } from "@/lib/workers/runtime-health";

const now = new Date("2026-07-29T12:00:00.000Z");

describe("getWorkerRuntimeHealth", () => {
  beforeEach(() => findManyMock.mockReset());

  it("keeps a fresh running sibling healthy during a rolling stop", async () => {
    const row = { workerId: "backup", startedAt: now, lastError: null };
    findManyMock.mockResolvedValueOnce([
      { ...row, instanceId: "stopping", status: "STOPPED", lastHeartbeatAt: now },
      { ...row, instanceId: "serving", status: "RUNNING", lastHeartbeatAt: new Date(now.getTime() - 10_000) },
    ]);
    const [health] = await getWorkerRuntimeHealth(now);
    expect(health).toMatchObject({ instanceId: "serving", healthy: true,
      instances: [{ instanceId: "stopping", status: "STOPPED" }, { instanceId: "serving", status: "RUNNING" }] });
  });

  it.each([
    [-60_001, "STALE"],
    [-60_000, "RUNNING"],
    [60_000, "RUNNING"],
    [60_001, "STALE"],
  ] as const)("bounds the clock difference in both directions (%i ms)", async (offset, status) => {
    findManyMock.mockResolvedValueOnce([{
      workerId: "backup", instanceId: "clock", startedAt: now, status: "RUNNING",
      lastHeartbeatAt: new Date(now.getTime() + offset), lastError: null,
    }]);
    const [health] = await getWorkerRuntimeHealth(now);
    expect(health).toMatchObject({ status, healthy: status === "RUNNING", started: status === "RUNNING" });
  });

  it("prefers fresh reports even if a future heartbeat sorts first for several workers", async () => {
    const row = { startedAt: now, lastError: null, status: "RUNNING", lastHeartbeatAt: now };
    const skewed = { ...row, instanceId: "skewed", lastHeartbeatAt: new Date(now.getTime() + 90_000) };
    findManyMock.mockResolvedValueOnce([
      { ...skewed, workerId: "backup" },
      { ...skewed, workerId: "scheduled-task" },
      { ...row, workerId: "scheduled-task", instanceId: "failed", status: "FAILED", lastError: "failed to poll" },
      { ...row, workerId: "backup", instanceId: "stopping", status: "STOPPED" },
      { ...row, workerId: "backup", instanceId: "serving", lastHeartbeatAt: new Date(now.getTime() - 60_000) },
    ]);
    const [backup, scheduler] = await getWorkerRuntimeHealth(now);
    expect(backup).toMatchObject({ instanceId: "serving", status: "RUNNING", healthy: true });
    expect(backup?.instances?.map(member => member.instanceId)).toEqual(["skewed", "stopping", "serving"]);
    expect(scheduler).toMatchObject({ instanceId: "failed", status: "FAILED", healthy: false, lastError: "failed to poll" });
  });

  it("reports recent running, missing, stale, and failed runtimes accurately", async () => {
    findManyMock.mockResolvedValue([
      {
        workerId: "backup",
        instanceId: "host:42",
        status: "RUNNING",
        startedAt: new Date("2026-07-29T11:55:00.000Z"),
        lastHeartbeatAt: new Date("2026-07-29T11:59:45.000Z"),
        lastError: null,
      },
    ]);
    let result = await getWorkerRuntimeHealth(now);
    expect(result[0]).toMatchObject({ id: "backup", started: true, healthy: true, status: "RUNNING" });
    expect(result[1]).toMatchObject({ id: "scheduled-task", started: false, status: "MISSING" });

    findManyMock.mockResolvedValueOnce([
      {
        workerId: "backup",
        instanceId: "host:41",
        status: "RUNNING",
        startedAt: new Date("2026-07-29T11:00:00.000Z"),
        lastHeartbeatAt: new Date("2026-07-29T11:58:59.000Z"),
        lastError: null,
      },
    ]);
    result = await getWorkerRuntimeHealth(now);
    expect(result[0]).toMatchObject({ started: false, healthy: false, status: "STALE" });

    findManyMock.mockResolvedValueOnce([
      {
        workerId: "backup",
        instanceId: "host:42",
        status: "FAILED",
        startedAt: now,
        lastHeartbeatAt: now,
        lastError: "disk full",
      },
    ]);
    result = await getWorkerRuntimeHealth(now);
    expect(result[0]).toMatchObject({ started: false, status: "FAILED", lastError: "disk full" });
  });
});
