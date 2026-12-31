import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ServerHealth } from "@/lib/monitoring";

const createMany = vi.fn();
const deleteMany = vi.fn();
const checkClaim = vi.fn();
const transaction = vi.fn((run: (tx: unknown) => Promise<unknown>) =>
  run({ $queryRaw: checkClaim, metricSnapshot: { deleteMany } }));
const serverFindMany = vi.fn();
const writeLatestMetrics = vi.fn();

vi.mock("@/lib/db", () => ({
  prisma: {
    $transaction: transaction,
    metricSnapshot: {
      createMany,
      create: vi.fn(),
      findMany: vi.fn(),
      deleteMany,
    },
    server: {
      findMany: serverFindMany,
      findUnique: vi.fn(),
    },
  },
}));
vi.mock("@/lib/public-status/latest-writer", () => ({ writeLatestMetrics }));

const { latestMetricInput, pruneMetricSnapshots, snapshotHealthOverview } = await import("../service-metrics");

it("commits each metric cleanup batch separately and stops before deleting under a lost lease", async () => {
  const cutoff = new Date("2026-10-01T00:00:00Z");
  const claim = { jobId: "sampler", workerId: "worker", attempts: 1, signal: new AbortController().signal };
  checkClaim.mockResolvedValueOnce([{ id: claim.jobId }]).mockResolvedValueOnce([{ id: claim.jobId }]).mockResolvedValueOnce([]);
  deleteMany.mockResolvedValueOnce({ count: 2_000 });
  await expect(pruneMetricSnapshots(cutoff, claim)).rejects.toThrow("lease lost");
  expect(transaction).toHaveBeenCalledTimes(2);
  expect(deleteMany).toHaveBeenCalledExactlyOnceWith({ where: { createdAt: { lt: cutoff } }, limit: 2_000 });
});

const overview = (servers: ServerHealth[]) => ({ total: servers.length, online: 0, warning: 0, critical: 0, offline: 0, servers });

describe("snapshotHealthOverview", () => {
  beforeEach(() => {
    createMany.mockReset();
    createMany.mockResolvedValue({ count: 2 });
    writeLatestMetrics.mockReset();
    writeLatestMetrics.mockResolvedValue(1);
    serverFindMany.mockReset();
    serverFindMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) =>
      (where.id.in ?? []).map((id: string) => ({ id, teamId: null })),
    );
  });

  it("records offline hosts as isOnline=false with the failed probe", async () => {
    await snapshotHealthOverview(overview([
      {
        serverId: "s1",
        serverName: "a",
        host: "1.1.1.1",
        enabled: true,
        status: "offline",
        probeStatus: "failed",
        lastCheck: "2026-12-31T13:00:00Z",
        error: "Network unreachable",
      },
    ]));
    expect(createMany).toHaveBeenCalledWith({
      data: [{ serverId: "s1", cpuUsage: 0, memUsage: 0, diskUsage: 0, isOnline: false, intervalSeconds: 300, observedAt: new Date("2026-12-31T13:00:00Z"), probeStatus: "failed", probeLatencyMs: null, teamId: null }],
    });
  });

  it("records a reachable host with no metrics channel as online, with no values", async () => {
    // It was recorded offline with zeros: 0% uptime every day for a Windows
    // server in use, and zeros in every average that read the samples.
    await snapshotHealthOverview(overview([
      {
        serverId: "w1",
        serverName: "Windows",
        host: "10.0.0.9",
        enabled: true,
        status: "healthy",
        probeStatus: "ok",
        latencyMs: 12,
        lastCheck: "2026-12-31T13:00:00Z",
        metricsUnavailable: true,
      },
    ]));
    expect(createMany).toHaveBeenCalledWith({
      data: [{ serverId: "w1", cpuUsage: null, memUsage: null, diskUsage: null, isOnline: true, intervalSeconds: 300, observedAt: new Date("2026-12-31T13:00:00Z"), probeStatus: "ok", probeLatencyMs: 12, teamId: null }],
    });
    expect(writeLatestMetrics.mock.lastCall?.[0]).toEqual([expect.objectContaining({ serverId: "w1", online: true })]);
    const latest = writeLatestMetrics.mock.calls[0]![0][0];
    expect(latest.metrics).toBeUndefined();
    expect(latest.offlineReason).toBeUndefined();
  });

  it("records SSH-auth warning hosts as isOnline=false instead of omitting them", async () => {
    await snapshotHealthOverview(overview([
      {
        serverId: "s11",
        serverName: "11",
        host: "198.51.100.44",
        enabled: true,
        status: "warning",
        probeStatus: "ok",
        latencyMs: 41.5,
        lastCheck: "2026-12-31T13:00:00Z",
        error: "SSH unreachable: All configured authentication methods failed",
      },
    ]), { intervalSeconds: 600 });
    expect(createMany).toHaveBeenCalledWith({
      data: [{ serverId: "s11", cpuUsage: 0, memUsage: 0, diskUsage: 0, isOnline: false, intervalSeconds: 600, observedAt: new Date("2026-12-31T13:00:00Z"), probeStatus: "ok", probeLatencyMs: 41.5, teamId: null }],
    });
  });

  it("keeps metric samples for healthy hosts; no probe means probeStatus null (not measured)", async () => {
    await snapshotHealthOverview(overview([
      {
        serverId: "s2",
        serverName: "ok",
        host: "2.2.2.2",
        enabled: true,
        status: "healthy",
        cpu: 12,
        mem: 34,
        diskMax: 50,
        lastCheck: "2026-12-31T13:00:00Z",
      },
    ]));
    expect(createMany).toHaveBeenCalledWith({
      data: [{
        serverId: "s2", cpuUsage: 12, memUsage: 34, diskUsage: 50, isOnline: true, intervalSeconds: 300, observedAt: new Date("2026-12-31T13:00:00Z"), probeStatus: null, probeLatencyMs: null, teamId: null,
        load1: null, processCount: null, tcpConnections: null, udpConnections: null,
      }],
    });
  });

  it("upserts the latest row for each checked server and survives an upsert failure", async () => {
    writeLatestMetrics.mockRejectedValueOnce(new Error("db down"));
    await snapshotHealthOverview(overview([
      { serverId: "s3", serverName: "x", host: "h", enabled: true, status: "offline", probeStatus: "failed", lastCheck: "2026-10-13T00:00:00.000Z" },
      { serverId: "s4", serverName: "y", host: "h", enabled: false, status: "offline", lastCheck: "2026-10-13T00:00:00.000Z" },
    ]));
    expect(writeLatestMetrics.mock.lastCall?.[0]).toEqual([
      expect.objectContaining({ serverId: "s3", online: false, offlineReason: "unreachable", intervalSeconds: 300 }),
    ]);
    // The durable history sample is still written.
    expect(createMany).toHaveBeenCalledTimes(1);
  });
});

describe("latestMetricInput", () => {
  const at = new Date("2026-10-13T10:00:00.000Z");

  it("uses the sample's own time and source for Agent data, without a probe", () => {
    const input = latestMetricInput({
      serverId: "a1",
      serverName: "agent",
      host: "h",
      enabled: true,
      status: "healthy",
      cpu: 5,
      mem: 6,
      diskMax: 7,
      lastCheck: "2026-10-13T09:59:10.000Z",
      metrics: {
        cpu: { usagePercent: 5, cores: 2, loadAvg: [0.1, 0.2, 0.3] },
        memory: { totalMb: 1024, usedMb: 512, availableMb: 512, usagePercent: 50 },
        disk: [{ mount: "/", totalGb: "20G", usedGb: "5G", usagePercent: 25 }],
        network: [{ iface: "eth0", rxBytes: "9007199254740993", txBytes: 50 }],
        uptime: "2 days, 3:04",
        timestamp: "2026-10-13T09:59:10.000Z",
        source: "agent",
      },
    }, at, 300);
    expect(input).toMatchObject({ serverId: "a1", online: true, checkedAt: at, probe: null, intervalSeconds: 300 });
    expect(input?.metrics?.sampledAt.toISOString()).toBe("2026-10-13T09:59:10.000Z");
    expect(input?.metrics?.source).toBe("agent");
    expect(input?.metrics?.values).toMatchObject({ netRxBytes: "9007199254740993", netTxBytes: 50 });
    expect(input?.metrics?.values).toMatchObject({ cpuUsage: 5, memUsedMb: 512, netIface: "eth0", uptimeSeconds: 2 * 86_400 + 3 * 3_600 + 4 * 60 });
  });

  it("marks a reachable host whose metrics failed as collect_failed with its RTT", () => {
    expect(latestMetricInput({ serverId: "w", serverName: "w", host: "h", enabled: true, status: "warning", probeStatus: "ok", latencyMs: 12, lastCheck: "x" }, at, 300)).toMatchObject({
      online: false,
      offlineReason: "collect_failed",
      probe: { at, ok: true, latencyMs: 12 },
    });
  });

  it("skips disabled servers", () => {
    expect(latestMetricInput({ serverId: "d", serverName: "d", host: "h", enabled: false, status: "offline", lastCheck: "x" }, at, 300)).toBeNull();
  });
});
