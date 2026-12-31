import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Tests for the health collection integration: the lightweight TCP
 * probe must run BEFORE the heavy SSH pull, and its result must drive
 * whether we mark a server offline (network unreachable) vs warning (host up
 * but SSH unreachable) vs healthy / critical (full metrics).
 *
 * The two upstream collaborators (`collectServerMetrics` and `tcpProbe`) are
 * stubbed; this file does not exercise real sockets.
 */

const { prismaMock, collectServerMetricsMock, tcpProbeMock } = vi.hoisted(() => ({
  prismaMock: {
    server: {
      findMany: vi.fn(),
    },
    trafficSnapshot: {
      findMany: vi.fn(),
      createMany: vi.fn(async () => ({ count: 1 })),
      findFirst: vi.fn(),
    },
    $queryRaw: vi.fn(async (): Promise<Array<{ id: string } | { serverId: string; rx: string; tx: string; first_sample_at: Date }>> => []),
  },
  collectServerMetricsMock: vi.fn(),
  tcpProbeMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: { ...prismaMock, $transaction: (fn: (tx: unknown) => unknown) => fn(prismaMock) } }));
vi.mock("@/lib/concurrency/advisory-lock", () => ({ lockForTransaction: vi.fn() }));
vi.mock("@/lib/server/monitor", () => ({
  collectServerMetrics: collectServerMetricsMock,
}));
vi.mock("@/lib/server/connectivity", () => ({ tcpProbe: tcpProbeMock }));
vi.mock("@/lib/ssh/client", () => ({ resolvePinnedCustomerSshHost: vi.fn() }));

import { startOfMonthInAppTimeZone } from "@/lib/datetime/time-zone";
import { isUnmanageable } from "@/lib/monitoring/manageability";
import { collectAllHealth } from "../service-collect";
import { resolvePinnedCustomerSshHost } from "@/lib/ssh/client";

function goodMetrics() {
  return {
    cpu: { usagePercent: 30, cores: 4, loadAvg: [0.1, 0.1, 0.1] },
    memory: { totalMb: 16000, usedMb: 4000, availableMb: 12000, usagePercent: 25 },
    disk: [{ mount: "/", totalGb: "40G", usedGb: "10G", usagePercent: 25 }],
    network: [],
    uptime: "up 1 day",
    timestamp: new Date("2026-06-16T00:00:00Z").toISOString(),
  };
}

function highMetrics() {
  return {
    ...goodMetrics(),
    cpu: { usagePercent: 98, cores: 4, loadAvg: [4, 4, 4] },
  };
}

describe("collectAllHealth — TR-050 TCP probe integration", () => {
  beforeEach(() => {
    // resetAllMocks (not clearAllMocks) so .mockResolvedValueOnce queues
    // from previous tests don't leak — collectServerMetrics and tcpProbe
    // both use the once-queue pattern in the rollup test below.
    vi.resetAllMocks();
  });

  it("returns immediately for disabled servers without running the TCP probe", async () => {
    prismaMock.server.findMany.mockResolvedValueOnce([
      { id: "s1", name: "Disabled", host: "10.0.0.1", port: 22, enabled: false },
    ]);

    const result = await collectAllHealth();

    expect(tcpProbeMock).not.toHaveBeenCalled();
    expect(collectServerMetricsMock).not.toHaveBeenCalled();
    expect(result.total).toBe(1);
    expect(result.offline).toBe(1);
    expect(result.servers[0]?.status).toBe("offline");
    expect(result.servers[0]?.enabled).toBe(false);
  });

  it("checks a Windows server without the agent by its probe, with no collection", async () => {
    // Collection can only fail for it: a reachable server in daily RDP use read
    // as a warning, offline on the board and 0% uptime every day.
    prismaMock.server.findMany.mockResolvedValueOnce([
      { id: "w1", name: "Windows", host: "10.0.0.9", port: 3389, enabled: true, managementMode: "DIRECT", operatingSystem: "WINDOWS" },
    ]);
    tcpProbeMock.mockResolvedValueOnce({ ok: true, latencyMs: 12 });

    const result = await collectAllHealth();

    expect(collectServerMetricsMock).not.toHaveBeenCalled();
    expect(result.online).toBe(1);
    expect(result.servers[0]).toMatchObject({ status: "healthy", metricsUnavailable: true, probeStatus: "ok", latencyMs: 12 });
    expect(result.servers[0]?.error).toBeUndefined();

    prismaMock.server.findMany.mockResolvedValueOnce([
      { id: "w1", name: "Windows", host: "10.0.0.9", port: 3389, enabled: true, managementMode: "DIRECT", operatingSystem: "WINDOWS" },
    ]);
    tcpProbeMock.mockResolvedValueOnce({ ok: false, error: "timeout" });
    expect((await collectAllHealth()).servers[0]).toMatchObject({ status: "offline", probeStatus: "failed" });
  });

  it("dials only the approved address for customer probes and records refused hosts as offline", async () => {
    const row = { id: "w1", name: "Windows", host: "customer.example", port: 3389, enabled: true, origin: "CUSTOMER", operatingSystem: "WINDOWS", managementMode: "DIRECT" };
    prismaMock.server.findMany.mockResolvedValue([row]);
    vi.mocked(resolvePinnedCustomerSshHost).mockResolvedValueOnce("203.0.113.19").mockRejectedValueOnce(new Error("address refused"));
    tcpProbeMock.mockResolvedValue({ ok: true, latencyMs: 1 });
    expect((await collectAllHealth()).online).toBe(1);
    expect(prismaMock.server.findMany).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({ origin: true }) }));
    expect(tcpProbeMock).toHaveBeenCalledWith("203.0.113.19", 3389, 2_000);
    expect((await collectAllHealth()).servers[0]).toMatchObject({ host: row.host, status: "offline", probeStatus: "failed" });
    expect(tcpProbeMock).toHaveBeenCalledTimes(1);
  });

  it("[R4-4] does not call a server out of reach when the login works and only its readings are missing", async () => {
    // A reduced or foreign system answers the login and has no /proc readings: the offline alert would open on it and never close.
    const row = { id: "s1", name: "Router", host: "10.0.0.5", port: 22, enabled: true, managementMode: "DIRECT", operatingSystem: "LINUX" };
    prismaMock.server.findMany.mockResolvedValue([row]);
    tcpProbeMock.mockResolvedValue({ ok: true, latencyMs: 4 });
    collectServerMetricsMock.mockResolvedValueOnce({ error: "监控数据不可用", serverId: "s1", connected: true });
    const reachable = (await collectAllHealth()).servers[0]!;
    expect(reachable).toMatchObject({ status: "warning", probeStatus: "ok", error: "监控数据不可用" });
    expect(isUnmanageable(reachable)).toBe(false);
    collectServerMetricsMock.mockResolvedValueOnce({ error: "SSH 登录被拒绝", serverId: "s1" });
    expect(isUnmanageable((await collectAllHealth()).servers[0]!)).toBe(true);
  });

  it("probes a large fleet a few at a time, not all at once", async () => {
    // Every server got its TCP probe and SSH collection at the same moment: hundreds of sockets in one burst.
    const fleet = Array.from({ length: 40 }, (_, n) => ({ id: `s${n}`, name: `Server ${n}`, host: `10.0.0.${n}`, port: 22, enabled: true, managementMode: "DIRECT", operatingSystem: "LINUX" }));
    prismaMock.server.findMany.mockResolvedValueOnce(fleet);
    let active = 0;
    let peak = 0;
    tcpProbeMock.mockImplementation(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return { ok: false, error: "timeout" };
    });

    const result = await collectAllHealth();

    expect(result.total).toBe(40);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(8);
  });

  it("marks a server offline with 网络不可达 reason when the TCP probe fails", async () => {
    prismaMock.server.findMany.mockResolvedValueOnce([
      { id: "s1", name: "Unreachable", host: "10.0.0.1", port: 22, enabled: true },
    ]);
    tcpProbeMock.mockResolvedValueOnce({ ok: false, error: "ECONNREFUSED" });
    collectServerMetricsMock.mockResolvedValueOnce(goodMetrics());

    const result = await collectAllHealth();

    expect(tcpProbeMock).toHaveBeenCalledWith("10.0.0.1", 22, 2_000);
    // SSH pull should be SKIPPED — no point asking the daemon if the
    // host isn't even answering on the network.
    expect(collectServerMetricsMock).not.toHaveBeenCalled();
    expect(result.servers[0]?.status).toBe("offline");
    expect(result.servers[0]?.error).toContain("Network unreachable: ECONNREFUSED");
    expect(result.servers[0]?.error).toContain("ECONNREFUSED");
    expect(result.servers[0]?.latencyMs).toBeUndefined();
  });

  it("marks a server warning (not offline) when TCP succeeds but SSH fails", async () => {
    prismaMock.server.findMany.mockResolvedValueOnce([
      { id: "s1", name: "SshDown", host: "10.0.0.1", port: 22, enabled: true },
    ]);
    tcpProbeMock.mockResolvedValueOnce({ ok: true, latencyMs: 7 });
    collectServerMetricsMock.mockResolvedValueOnce({ error: "SSH 命令执行失败" });

    const result = await collectAllHealth();

    expect(tcpProbeMock).toHaveBeenCalledTimes(1);
    expect(collectServerMetricsMock).toHaveBeenCalledTimes(1);
    expect(result.servers[0]?.status).toBe("warning");
    expect(result.servers[0]?.error).toContain("SSH unreachable");
    expect(result.servers[0]?.error).toContain("RTT 7ms");
    expect(result.servers[0]?.latencyMs).toBe(7);
  });

  it("treats a thrown collectServerMetrics as warning, not offline, when TCP succeeded", async () => {
    prismaMock.server.findMany.mockResolvedValueOnce([
      { id: "s1", name: "Throwing", host: "10.0.0.1", port: 22, enabled: true },
    ]);
    tcpProbeMock.mockResolvedValueOnce({ ok: true, latencyMs: 12 });
    collectServerMetricsMock.mockRejectedValueOnce(new Error("decrypt failed"));

    const result = await collectAllHealth();

    expect(result.servers[0]?.status).toBe("warning");
    expect(result.servers[0]?.error).toContain("Collection failed (host online, RTT 12ms): decrypt failed");
    expect(result.servers[0]?.error).toContain("decrypt failed");
    expect(result.servers[0]?.latencyMs).toBe(12);
  });

  it("returns healthy with latencyMs when both TCP and SSH succeed with good metrics", async () => {
    prismaMock.server.findMany.mockResolvedValueOnce([
      { id: "s1", name: "Healthy", host: "10.0.0.1", port: 22, enabled: true },
    ]);
    tcpProbeMock.mockResolvedValueOnce({ ok: true, latencyMs: 3 });
    collectServerMetricsMock.mockResolvedValueOnce({
      ...goodMetrics(),
      network: [
        { iface: "eth0", rxBytes: 1000, txBytes: 2000 },
        { iface: "lo", rxBytes: 50, txBytes: 50 },
      ],
    });

    const result = await collectAllHealth();

    expect(result.servers[0]?.status).toBe("healthy");
    expect(result.servers[0]?.latencyMs).toBe(3);
    expect(result.servers[0]?.cpu).toBe(30);
    expect(result.servers[0]?.memUsedMb).toBe(4000);
    expect(result.servers[0]?.memTotalMb).toBe(16000);
    expect(result.servers[0]?.diskUsedLabel).toBe("10G");
    expect(result.servers[0]?.diskTotalLabel).toBe("40G");
    expect(result.servers[0]?.networkRxBytes).toBe(1050);
    expect(result.servers[0]?.networkTxBytes).toBe(2050);
    expect(result.servers[0]?.error).toBeUndefined();
  });

  it("labels disk sizes from the same partition as diskMax", async () => {
    prismaMock.server.findMany.mockResolvedValueOnce([
      { id: "s1", name: "Two disks", host: "10.0.0.1", port: 22, enabled: true },
    ]);
    tcpProbeMock.mockResolvedValueOnce({ ok: true, latencyMs: 3 });
    collectServerMetricsMock.mockResolvedValueOnce({
      ...goodMetrics(),
      disk: [
        { mount: "/", totalGb: "100G", usedGb: "20G", usagePercent: 20 },
        { mount: "/data", totalGb: "400G", usedGb: "360G", usagePercent: 90 },
      ],
    });

    const result = await collectAllHealth();

    // diskMax keeps its fullest-partition meaning (health and alerts).
    expect(result.servers[0]?.diskMax).toBe(90);
    expect(result.servers[0]?.diskUsedLabel).toBe("360G");
    expect(result.servers[0]?.diskTotalLabel).toBe("400G");
  });

  it("keeps a missing disk and an unmeasured network rate separate from the measured memory", async () => {
    prismaMock.server.findMany.mockResolvedValueOnce([{ id: "partial", name: "Partial", host: "localhost", port: 1, enabled: true }]);
    tcpProbeMock.mockResolvedValueOnce({ ok: true, latencyMs: 1 });
    collectServerMetricsMock.mockResolvedValueOnce({ ...goodMetrics(), disk: [], network: [{ iface: "eth0", rxBytes: 1000, txBytes: 2000 }] });
    const { servers: [row] } = await collectAllHealth();
    expect(row).toMatchObject({ mem: 25, cpu: 30, diskMax: undefined, networkInKbps: undefined, networkOutKbps: undefined });
  });

  it("returns critical when TCP + SSH succeed and metrics exceed thresholds", async () => {
    prismaMock.server.findMany.mockResolvedValueOnce([
      { id: "s1", name: "Hot", host: "10.0.0.1", port: 22, enabled: true },
    ]);
    tcpProbeMock.mockResolvedValueOnce({ ok: true, latencyMs: 4 });
    collectServerMetricsMock.mockResolvedValueOnce(highMetrics());

    const result = await collectAllHealth();

    expect(result.servers[0]?.status).toBe("critical");
    expect(result.servers[0]?.latencyMs).toBe(4);
    expect(result.servers[0]?.cpu).toBe(98);
  });

  it("rolls up counts across the 4 enabled states plus disabled", async () => {
    prismaMock.server.findMany.mockResolvedValueOnce([
      { id: "s1", name: "Healthy", host: "10.0.0.1", port: 22, enabled: true },
      { id: "s2", name: "Hot", host: "10.0.0.2", port: 22, enabled: true },
      { id: "s3", name: "SshDown", host: "10.0.0.3", port: 22, enabled: true },
      { id: "s4", name: "Unreachable", host: "10.0.0.4", port: 22, enabled: true },
      { id: "s5", name: "Disabled", host: "10.0.0.5", port: 22, enabled: false },
    ]);
    tcpProbeMock
      .mockResolvedValueOnce({ ok: true, latencyMs: 1 })
      .mockResolvedValueOnce({ ok: true, latencyMs: 2 })
      .mockResolvedValueOnce({ ok: true, latencyMs: 3 })
      .mockResolvedValueOnce({ ok: false, error: "EHOSTUNREACH" });
    collectServerMetricsMock
      .mockResolvedValueOnce(goodMetrics())
      .mockResolvedValueOnce(highMetrics())
      .mockResolvedValueOnce({ error: "auth fail" });
    // The unreachable case skips the SSH call entirely.

    const result = await collectAllHealth();

    expect(result.total).toBe(5);
    expect(result.online).toBe(3); // healthy + warning + critical (SSH-reachable)
    expect(result.critical).toBe(1);
    expect(result.warning).toBe(1);
    // offline counts both the unreachable and the disabled server.
    expect(result.offline).toBe(2);
  });

  it("counts an SSH-reachable host with unmeasured CPU (status unknown) as online rather than offline", async () => {
    prismaMock.server.findMany.mockResolvedValueOnce([
      { id: "s-unknown", name: "IdleLongUptime", host: "10.0.0.8", port: 22, enabled: true },
    ]);
    tcpProbeMock.mockResolvedValueOnce({ ok: true, latencyMs: 65 });
    collectServerMetricsMock.mockResolvedValueOnce({
      ...goodMetrics(),
      cpu: { usagePercent: null, cores: 2, loadAvg: [0, 0, 0] },
    });

    const result = await collectAllHealth();

    expect(result.servers[0]?.status).toBe("unknown");
    expect(result.online).toBe(1);
    expect(result.offline).toBe(0);
  });

  it("does NOT persist a durable traffic snapshot on an ad-hoc collect (no persistTraffic)", async () => {
    prismaMock.server.findMany.mockResolvedValueOnce([
      { id: "s1", name: "Healthy", host: "10.0.0.1", port: 22, enabled: true },
    ]);
    tcpProbeMock.mockResolvedValueOnce({ ok: true, latencyMs: 3 });
    collectServerMetricsMock.mockResolvedValueOnce({
      ...goodMetrics(),
      network: [{ iface: "eth0", rxBytes: 1000, txBytes: 2000 }],
    });

    // Dashboard poll / alert-eval shape: no persist opt-in.
    await collectAllHealth();

    expect(prismaMock.trafficSnapshot.createMany).not.toHaveBeenCalled();
  });

  it("persists exactly one durable traffic snapshot per reachable server when persistTraffic is set", async () => {
    prismaMock.server.findMany.mockResolvedValueOnce([
      { id: "s1", name: "Healthy", host: "10.0.0.1", port: 22, enabled: true },
      { id: "s2", name: "Down", host: "10.0.0.2", port: 22, enabled: true },
    ]);
    tcpProbeMock
      .mockResolvedValueOnce({ ok: true, latencyMs: 3 })
      .mockResolvedValueOnce({ ok: false, error: "EHOSTUNREACH" });
    collectServerMetricsMock.mockResolvedValueOnce({
      ...goodMetrics(),
      network: [{ iface: "eth0", rxBytes: 1000, txBytes: 2000 }],
    });

    // The transaction confirms the reachable server still has the sampled endpoint.
    prismaMock.$queryRaw.mockResolvedValueOnce([{ id: "s1" }]);
    // The sampler writes the new reading without querying the month's history.
    await collectAllHealth(undefined, { persistTraffic: true, includeMonthlyTraffic: false });
    expect(prismaMock.$queryRaw).toHaveBeenCalledOnce();

    // Only the reachable server with metrics gets a row; the unreachable one
    // never reaches the persist call.
    expect(prismaMock.trafficSnapshot.createMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.trafficSnapshot.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ source: "server", serverId: "s1", iface: "eth0" }),
      }),
    );
  });

  it("takes monthly traffic from the per-interface step sum (the SQL itself runs in the PostgreSQL integration test)", async () => {
    prismaMock.server.findMany.mockResolvedValueOnce([
      { id: "s1", name: "Healthy", host: "10.0.0.1", port: 22, enabled: true },
    ]);
    tcpProbeMock.mockResolvedValueOnce({ ok: true, latencyMs: 3 });
    collectServerMetricsMock.mockResolvedValueOnce(goodMetrics());
    prismaMock.$queryRaw.mockResolvedValueOnce([{ serverId: "s1", rx: "1000", tx: "500", first_sample_at: startOfMonthInAppTimeZone() }]);

    const result = await collectAllHealth();

    expect(result.servers[0]?.monthlyRxBytes).toBe(1_000);
    expect(result.servers[0]?.monthlyTxBytes).toBe(500);
    expect(result.servers[0]?.monthlyTrafficSince).toBeUndefined();
    expect(prismaMock.trafficSnapshot.findMany).not.toHaveBeenCalled();
  });

  it("says when the month's traffic was only counted from part-way through the month", async () => {
    prismaMock.server.findMany.mockResolvedValueOnce([
      { id: "s1", name: "Healthy", host: "10.0.0.1", port: 22, enabled: true },
    ]);
    tcpProbeMock.mockResolvedValueOnce({ ok: true, latencyMs: 3 });
    collectServerMetricsMock.mockResolvedValueOnce(goodMetrics());
    const firstSample = new Date(startOfMonthInAppTimeZone().getTime() + 5 * 24 * 60 * 60 * 1000);
    prismaMock.$queryRaw.mockResolvedValueOnce([{ serverId: "s1", rx: "1000", tx: "500", first_sample_at: firstSample }]);

    const result = await collectAllHealth();

    expect(result.servers[0]?.monthlyRxBytes).toBe(1_000);
    expect(result.servers[0]?.monthlyTrafficSince).toBe(firstSample.toISOString());
  });

  it("keeps an Agent's rates when its last report is read again", async () => {
    // The Agent reports once a minute; the dashboard reads far more often.
    // Re-reading one report moved the baseline to "now", so the next
    // report's minute of bytes was divided by a few seconds.
    const servers = [{ id: "s-agent", name: "Agent", host: "10.0.0.2", port: 22, enabled: true }];
    const report = (rx: number, at: string) => ({ ...goodMetrics(), timestamp: at, network: [{ iface: "eth0", rxBytes: rx, txBytes: 0 }] });
    const read = async (metrics: ReturnType<typeof report>) => {
      prismaMock.server.findMany.mockResolvedValueOnce(servers);
      tcpProbeMock.mockResolvedValueOnce({ ok: true, latencyMs: 3 });
      collectServerMetricsMock.mockResolvedValueOnce(metrics);
      return (await collectAllHealth()).servers[0]!;
    };
    await read(report(0, "2026-10-19T10:00:00.000Z"));
    const first = await read(report(60 * 1024 * 100, "2026-10-19T10:01:00.000Z")); // 100 KiB/s over a minute
    const again = await read(report(60 * 1024 * 100, "2026-10-19T10:01:00.000Z"));
    const next = await read(report(2 * 60 * 1024 * 100, "2026-10-19T10:02:00.000Z"));
    expect([first.networkInKbps, again.networkInKbps, next.networkInKbps]).toEqual([100, 100, 100]);
    const reset = await read(report(0, "2026-10-19T10:03:00.000Z"));
    expect(reset.networkInKbps).toBeUndefined();
    expect(reset.networkOutKbps).toBe(0);
    const reconnected = await read(report(1_000_000_000, "2026-10-19T12:03:00.000Z"));
    expect(reconnected.networkInKbps).toBeUndefined();
    expect((await read(report(1_000_061_440, "2026-10-19T12:04:00.000Z"))).networkInKbps).toBe(1);
    for (const minute of [5, 6, 7]) {
      const sample = report(1_000_061_440 + (minute - 4) * 60 * 1024 * 100, `2026-10-19T12:0${minute}:00.000Z`);
      if (minute !== 6) sample.network.unshift({ iface: "bridge", rxBytes: 600 * 1024 * 1024, txBytes: 0 });
      expect((await read(sample)).networkInKbps).toBe(100);
    }
    servers[0]!.host = "10.0.0.3";
    expect((await read(report(1_000_122_880, "2026-10-19T12:05:00.000Z"))).networkInKbps).toBeUndefined();
  });
});
