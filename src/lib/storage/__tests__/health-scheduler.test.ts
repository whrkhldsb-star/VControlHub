import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Lazy storage health probe — unit tests.
 *
 * The scheduler is fire-and-forget: the public surface is the side
 * effect of "schedule returned, work started". These tests assert:
 *   - the schedule call returns synchronously (doesn't await the probe)
 *   - the probe function correctly short-circuits when nothing is stale
 *   - the probe function calls `checkStorageNodeHealth` for each
 *     candidate returned by Prisma
 *   - the probe function never throws (Promise.allSettled + per-node
 *     `.catch` swallowing)
 */

const { prismaMock, checkStorageNodeHealthMock } = vi.hoisted(() => ({
  prismaMock: {
    storageNode: {
      findMany: vi.fn(),
    },
  },
  checkStorageNodeHealthMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: prismaMock }));
vi.mock("@/lib/storage/service-nodes", () => ({
  checkStorageNodeHealth: checkStorageNodeHealthMock,
}));

import { probeAllStaleStorageNodes, scheduleStorageNodeHealthProbe } from "../health";

describe("TR-049 scheduleStorageNodeHealthProbe", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns synchronously without waiting for the probe to finish", async () => {
    vi.useFakeTimers();
    const candidates = Promise.withResolvers<{ id: string }[]>();
    prismaMock.storageNode.findMany.mockReturnValueOnce(candidates.promise);
    checkStorageNodeHealthMock.mockResolvedValueOnce({ healthStatus: "HEALTHY" });

    expect(scheduleStorageNodeHealthProbe()).toBeUndefined();
    await vi.runAllTimersAsync();
    expect(prismaMock.storageNode.findMany).toHaveBeenCalledOnce();
    expect(checkStorageNodeHealthMock).not.toHaveBeenCalled();

    candidates.resolve([{ id: "node-1" }]);
    await vi.runAllTimersAsync();
    expect(checkStorageNodeHealthMock).toHaveBeenCalledExactlyOnceWith("node-1");
  });

  it("short-circuits to a no-op when no storage nodes are stale", async () => {
    prismaMock.storageNode.findMany.mockResolvedValueOnce([]);
    const result = await probeAllStaleStorageNodes();
    expect(result).toEqual({ scanned: 0, probed: 0 });
    expect(checkStorageNodeHealthMock).not.toHaveBeenCalled();
  });

  it("probes every candidate returned by Prisma in parallel", async () => {
    prismaMock.storageNode.findMany.mockResolvedValueOnce([
      { id: "node-1" },
      { id: "node-2" },
      { id: "node-3" },
    ]);
    checkStorageNodeHealthMock.mockResolvedValue({
      healthStatus: "HEALTHY",
      lastHealthError: null,
    } as never);

    const result = await probeAllStaleStorageNodes();

    expect(checkStorageNodeHealthMock).toHaveBeenCalledTimes(3);
    expect(checkStorageNodeHealthMock).toHaveBeenCalledWith("node-1");
    expect(checkStorageNodeHealthMock).toHaveBeenCalledWith("node-2");
    expect(checkStorageNodeHealthMock).toHaveBeenCalledWith("node-3");
    expect(result).toEqual({ scanned: 3, probed: 3 });
  });

  it("does not reject when one or more probes throw", async () => {
    prismaMock.storageNode.findMany.mockResolvedValueOnce([
      { id: "node-1" },
      { id: "node-2" },
    ]);
    checkStorageNodeHealthMock
      .mockRejectedValueOnce(new Error("ECONNREFUSED"))
      .mockResolvedValueOnce({ healthStatus: "HEALTHY" } as never);

    // Must not reject — the function is the "best effort" entry point
    // invoked from a status handler; a thrown rejection would bubble
    // up and break the polling dashboard.
    const result = await probeAllStaleStorageNodes();
    expect(result).toEqual({ scanned: 2, probed: 2 });
  });

  it("respects the PROBE_BATCH_LIMIT cap so a giant fleet doesn't fan out unboundedly", async () => {
    // findMany receives the take value, and Prisma enforces it
    // server-side, so we just assert the cap is what we expect.
    prismaMock.storageNode.findMany.mockResolvedValueOnce([]);
    await probeAllStaleStorageNodes();
    expect(prismaMock.storageNode.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 50 }),
    );
  });
});
