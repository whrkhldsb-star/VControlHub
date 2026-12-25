// @vitest-environment node
/**
 * Status board against a real, isolated PostgreSQL (RUN_DATABASE_INTEGRATION_TESTS=1,
 * loopback host, database name containing audit/test/_ci). Covers the SQL the
 * unit tests cannot: the latest-metrics upsert, the visibility rule, revocation,
 * ownership changes, history bucketing, coverage and the uptime rollup.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { prisma } from "@/lib/db";
import { snapshotHealthOverview } from "@/lib/health/service-metrics";
import { rollupServerUptimeForDay } from "@/lib/uptime/rollup";
import { startOfDayInAppTimeZone, startOfMonthInAppTimeZone } from "@/lib/datetime/time-zone";
import { writeLatestMetrics, type LatestMetricInput } from "./latest-writer";
import { applyNodeBatch, updateNodePublication } from "./nodes-admin";
import { invalidatePublicStatusCache, loadVisibleNodeRows } from "./projection";
import { queryCoverage, queryNetworkBuckets, queryResourceBuckets } from "./history";
import { clearPublicHistoryCache, readPublicBoard, readPublicHistory, readPublicNode } from "./read";
import { publicSiteFields } from "./site";
import type { PublicSiteUpdate } from "./site-config";
import * as siteService from "./site";
import { DEFAULT_BOARD_QUERY } from "./query";
import type { NormalizedMetrics } from "./normalize";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

vi.mock("@/lib/storage/health", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/storage/health")>(),
  scheduleStorageNodeHealthProbe: vi.fn(),
}));

const RUN = process.env.RUN_DATABASE_INTEGRATION_TESTS === "1";

function values(rx: bigint | null, tx: bigint | null, iface = "eth0"): NormalizedMetrics {
  return {
    cpuUsage: 10, cpuCores: 2, load1: 0.1, load5: 0.1, load15: 0.1, memUsage: 50, memUsedMb: 512, memTotalMb: 1024,
    swapUsage: null, diskUsage: 40, diskUsedBytes: 1e9, diskTotalBytes: 2e9, uptimeSeconds: 100, netIface: iface, netRxBytes: rx, netTxBytes: tx,
    arch: "x86_64", kernelVersion: "6.8.0-45-generic", osName: "Ubuntu 24.04.1 LTS", cpuModel: "AMD EPYC 7763", virtualization: "kvm",
    processCount: 120, tcpConnections: 40, udpConnections: 5,
  };
}

/** The settings row alone, without the audit entry the settings page writes with it. */
function saveSite(input: PublicSiteUpdate) {
  const data = { enabled: input.enabled, ...publicSiteFields(input, "integration-admin") };
  return prisma.publicStatusSite.upsert({ where: { id: "default" }, create: { id: "default", ...data }, update: data });
}

describe.skipIf(!RUN)("public status board (PostgreSQL)", () => {
  const prefix = `ps-${randomUUID().slice(0, 8)}`;
  const teamA = `${prefix}-team-a`;
  const teamB = `${prefix}-team-b`;
  const teamGone = `${prefix}-team-gone`;
  const ids = {
    pub: `${prefix}-pub`,
    legacy: `${prefix}-legacy`,
    hidden: `${prefix}-hidden`,
    unpub: `${prefix}-unpub`,
    disabled: `${prefix}-disabled`,
    moved: `${prefix}-moved`,
    goneTeam: `${prefix}-gone`,
    metrics: `${prefix}-metrics`,
  };
  const publicIdOf = new Map<string, string>();

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.createMany({ data: [
      { id: teamA, name: `${prefix} A`, slug: `${prefix}-a` },
      { id: teamB, name: `${prefix} B`, slug: `${prefix}-b` },
      { id: teamGone, name: `${prefix} gone`, slug: `${prefix}-gone` },
    ] });
    await prisma.server.createMany({ data: [
      { id: ids.pub, name: "internal-pub", host: "203.0.113.10", username: "root", teamId: teamA },
      { id: ids.legacy, name: "internal-legacy", host: "203.0.113.11", username: "root" },
      { id: ids.hidden, name: "internal-hidden", host: "203.0.113.12", username: "root", teamId: teamA },
      { id: ids.unpub, name: "internal-unpub", host: "203.0.113.13", username: "root", teamId: teamA },
      { id: ids.disabled, name: "internal-disabled", host: "203.0.113.14", username: "root", teamId: teamA },
      { id: ids.moved, name: "internal-moved", host: "203.0.113.15", username: "root", teamId: teamA },
      { id: ids.goneTeam, name: "internal-gone", host: "203.0.113.16", username: "root", teamId: teamGone },
      { id: ids.metrics, name: "internal-metrics", host: "203.0.113.17", username: "root", teamId: teamA },
    ] });
    const publish = async (serverId: string, name: string, published = true) => {
      const saved = await updateNodePublication(serverId, {
        expectedTeamId: serverId === ids.legacy ? null : serverId === ids.goneTeam ? teamGone : teamA,
        // Keep this group on the board when the attention suite publishes 5,000 other nodes.
        displayName: name, groupName: prefix, region: "R", tags: ["t"], sortOrder: -1, note: null, maintenance: false, published,
      }, "integration-admin");
      publicIdOf.set(serverId, saved.publicId);
    };
    await publish(ids.pub, `${prefix} public`);
    await publish(ids.legacy, `${prefix} legacy`);
    await publish(ids.unpub, `${prefix} unpublished`, false);
    await publish(ids.disabled, `${prefix} disabled`);
    await publish(ids.moved, `${prefix} moved`);
    await publish(ids.goneTeam, `${prefix} gone`);
    await publish(ids.metrics, `${prefix} metrics`);
    // Changes made after publishing, outside the board's own code paths.
    await prisma.server.update({ where: { id: ids.disabled }, data: { enabled: false } });
    await prisma.server.update({ where: { id: ids.moved }, data: { teamId: teamB } });
    await prisma.team.update({ where: { id: teamGone }, data: { deletedAt: new Date() } });
    await saveSite({
      enabled: true, title: null, description: null, announcement: null, defaultView: "cards", refreshSeconds: 15,
      accent: "default", metrics: ["cpu", "memory", "disk", "network", "traffic", "uptime", "load", "latency", "availability"], showPlatformStatus: false,
    });
    invalidatePublicStatusCache();
  });

  beforeEach(() => {
    invalidatePublicStatusCache();
    clearPublicHistoryCache();
  });

  it("migrations leave the board closed and nothing published by default", async () => {
    const fresh = await prisma.server.create({ data: { id: `${prefix}-fresh`, name: "fresh", host: "203.0.113.99", username: "root" } });
    try {
      expect(await prisma.publicStatusNode.findUnique({ where: { serverId: fresh.id } })).toBeNull();
      const rows = await loadVisibleNodeRows();
      expect(rows.some((row) => row.serverId === fresh.id)).toBe(false);
    } finally {
      await prisma.server.delete({ where: { id: fresh.id } });
    }
  });

  it("cannot combine a revoked CPU policy with a value written after revocation", async () => {
    const publicId = publicIdOf.get(ids.pub)!;
    const site = await siteService.loadPublicSite();
    const load = siteService.loadPublicSite;
    const time = new Date();
    const initial = { serverId: ids.pub, online: true, checkedAt: time, intervalSeconds: 300,
      metrics: { source: "agent" as const, sampledAt: time, values: values(null, null) } };
    await writeLatestMetrics([initial]);
    const hook = vi.spyOn(siteService, "loadPublicSite").mockImplementationOnce(async (db) => {
      const policy = await load(db);
      await saveSite({ ...site, metrics: site.metrics.filter((metric) => metric !== "cpu") });
      const next = new Date(time.getTime() + 1000);
      await writeLatestMetrics([{ ...initial, checkedAt: next, metrics: { ...initial.metrics, sampledAt: next, values: { ...initial.metrics.values, cpuUsage: 98 } } }]);
      return policy;
    });
    try {
      expect((await readPublicNode(publicId))?.node.metrics.cpu?.usage).toBe(10);
      expect((await readPublicNode(publicId))?.node.metrics.cpu).toBeUndefined();
    } finally {
      hook.mockRestore();
      await saveSite(site);
      await prisma.serverMetricLatest.deleteMany({ where: { serverId: ids.pub } });
    }
  });

  it("shows only published, enabled, same-owner, live-customer servers", async () => {
    const visible = (await loadVisibleNodeRows()).filter((row) => row.serverId.startsWith(prefix)).map((row) => row.serverId).sort();
    expect(visible).toEqual([ids.legacy, ids.metrics, ids.pub].sort());
    for (const hidden of [ids.unpub, ids.disabled, ids.moved, ids.goneTeam]) {
      expect(await readPublicNode(publicIdOf.get(hidden)!)).toBeNull();
      expect(await readPublicHistory(publicIdOf.get(hidden)!, "24h")).toBeNull();
    }
    expect(await readPublicNode("aaaaaaaaaaaa")).toBeNull();
    expect(await readPublicNode("../../etc")).toBeNull();
  });

  it("never serialises internal fields in board, detail or history", async () => {
    const board = await readPublicBoard({ ...DEFAULT_BOARD_QUERY, q: prefix, pageSize: 100 });
    const detail = await readPublicNode(publicIdOf.get(ids.pub)!);
    const history = await readPublicHistory(publicIdOf.get(ids.pub)!, "1h");
    const json = JSON.stringify([board, detail, history]);
    expect(json).not.toMatch(/203\.0\.113|internal-|root|serverId|teamId|team-a|integration-admin/);
    expect(board?.filteredTotal).toBe(3);
  });

  it("revocation removes the node from list, detail, history and totals at once", async () => {
    const publicId = publicIdOf.get(ids.metrics)!;
    expect(await readPublicNode(publicId)).not.toBeNull();
    await applyNodeBatch({ action: "unpublish", serverIds: [ids.metrics] }, "integration-admin");
    invalidatePublicStatusCache();
    clearPublicHistoryCache();
    expect(await readPublicNode(publicId)).toBeNull();
    expect(await readPublicHistory(publicId, "24h")).toBeNull();
    const board = await readPublicBoard({ ...DEFAULT_BOARD_QUERY, q: prefix, pageSize: 100 });
    expect(board?.nodes.map((node) => node.id)).not.toContain(publicId);
    await applyNodeBatch({ action: "publish", serverIds: [ids.metrics], expectedOwners: { [ids.metrics]: teamA } }, "integration-admin");
  });

  it("batch publish is all-or-nothing when a selected owner's confirmation is stale", async () => {
    const publicId = publicIdOf.get(ids.metrics)!;
    await applyNodeBatch({ action: "unpublish", serverIds: [ids.metrics] }, "integration-admin");
    await expect(applyNodeBatch({ action: "publish", serverIds: [ids.metrics, ids.moved], expectedOwners: { [ids.metrics]: teamA, [ids.moved]: teamA } }, "integration-admin")).rejects.toMatchObject({ status: 409 });
    const row = await prisma.publicStatusNode.findUnique({ where: { serverId: ids.metrics }, select: { published: true, publishedAt: true } });
    expect(row).toEqual({ published: false, publishedAt: null });
    invalidatePublicStatusCache();
    expect(await readPublicNode(publicId)).toBeNull();

    await expect(applyNodeBatch({ action: "publish", serverIds: [ids.metrics], expectedOwners: { [ids.metrics]: teamA } }, "integration-admin")).resolves.toEqual({ changed: 1, skipped: [] });
    invalidatePublicStatusCache();
    expect(await readPublicNode(publicId)).not.toBeNull();
  });

  it("the cached board list re-checks visibility on every read (no invalidation call)", async () => {
    const query = { ...DEFAULT_BOARD_QUERY, q: prefix, pageSize: 100 };
    const visibleIds = async () => (await readPublicBoard(query))!.nodes.map((node) => node.id).sort();
    const publicId = publicIdOf.get(ids.pub)!;
    // Warm the cache.
    expect(await visibleIds()).toContain(publicId);
    expect((await readPublicBoard(query))!.summary.groups.find((group) => group.name === prefix)?.total).toBe(3);
    const cases: Array<[string, () => Promise<unknown>, () => Promise<unknown>]> = [
      ["server disabled", () => prisma.server.update({ where: { id: ids.pub }, data: { enabled: false } }), () => prisma.server.update({ where: { id: ids.pub }, data: { enabled: true } })],
      ["moved to another customer", () => prisma.server.update({ where: { id: ids.pub }, data: { teamId: teamB } }), () => prisma.server.update({ where: { id: ids.pub }, data: { teamId: teamA } })],
      ["customer deleted", () => prisma.team.update({ where: { id: teamA }, data: { deletedAt: new Date() } }), () => prisma.team.update({ where: { id: teamA }, data: { deletedAt: null } })],
      ["unpublished in the database", () => prisma.publicStatusNode.update({ where: { serverId: ids.pub }, data: { published: false } }), () => prisma.publicStatusNode.update({ where: { serverId: ids.pub }, data: { published: true } })],
    ];
    for (const [label, hide, restore] of cases) {
      await hide();
      try {
        const board = (await readPublicBoard(query))!;
        expect(board.nodes.map((node) => node.id), label).not.toContain(publicId);
        expect(board.summary.groups.find((group) => group.name === prefix)?.total, label).toBe(board.filteredTotal);
        expect(board.filteredTotal, label).toBeLessThan(3);
      } finally {
        await restore();
      }
      // Visible again at once: the cache is rebuilt when a visible node is missing.
      expect(await visibleIds(), `${label} restored`).toContain(publicId);
    }
  });

  it.each(["note", "tags"] as const)("rechecks the current host against saved %s on both batch paths and all public reads", async (field) => {
    const publicId = publicIdOf.get(ids.pub)!;
    const original = await prisma.publicStatusNode.findUniqueOrThrow({ where: { serverId: ids.pub } });
    const { host } = await prisma.server.findUniqueOrThrow({ where: { id: ids.pub } });
    const replacement = "standby.example.test";
    try {
      await prisma.publicStatusNode.update({ where: { serverId: ids.pub }, data: { [field]: field === "note" ? replacement : [replacement] } });
      expect((await readPublicBoard(DEFAULT_BOARD_QUERY))?.nodes.some((n) => n.id === publicId)).toBe(true);
      await prisma.server.update({ where: { id: ids.pub }, data: { host: replacement.toUpperCase() } });
      expect((await readPublicBoard(DEFAULT_BOARD_QUERY))?.nodes.some((n) => n.id === publicId)).toBe(false);
      expect(await readPublicNode(publicId)).toBeNull();
      expect(await readPublicHistory(publicId, "1h")).toBeNull();
      // The cached DTO still has the old text. Becoming visible again
      // after a text edit must fetch the newly approved version.
      await prisma.publicStatusNode.update({ where: { serverId: ids.pub }, data: { note: null, tags: [] } });
      const safe = (await readPublicBoard(DEFAULT_BOARD_QUERY))?.nodes.find((n) => n.id === publicId);
      expect(safe).toBeDefined();
      expect(JSON.stringify(safe)).not.toContain(replacement);
      await prisma.publicStatusNode.update({ where: { serverId: ids.pub }, data: { [field]: field === "note" ? replacement : [replacement] } });
      await applyNodeBatch({ action: "unpublish", serverIds: [ids.pub] }, "admin");
      for (const action of ["publish", "publish_named"] as const) {
        await expect(applyNodeBatch({ action, serverIds: [ids.pub], expectedOwners: { [ids.pub]: teamA } }, "admin")).resolves.toEqual({ changed: 0, skipped: [ids.pub] });
      }
      expect((await prisma.publicStatusNode.findUniqueOrThrow({ where: { serverId: ids.pub } })).published).toBe(false);
    } finally {
      await prisma.server.update({ where: { id: ids.pub }, data: { host } });
      await prisma.publicStatusNode.update({ where: { serverId: ids.pub }, data: { note: original.note, tags: original.tags, published: true } });
    }
  });

  it("a later ownership change hides the node from detail reads immediately (no cache)", async () => {
    const publicId = publicIdOf.get(ids.pub)!;
    await prisma.server.update({ where: { id: ids.pub }, data: { teamId: teamB } });
    try {
      expect(await readPublicNode(publicId)).toBeNull();
    } finally {
      await prisma.server.update({ where: { id: ids.pub }, data: { teamId: teamA } });
    }
    expect(await readPublicNode(publicId)).not.toBeNull();
  });

  it("a closed board answers nothing except an administrator preview", async () => {
    // Warm the cache first: a site change must apply without any invalidation call.
    expect(await readPublicBoard(DEFAULT_BOARD_QUERY)).not.toBeNull();
    await prisma.publicStatusSite.update({ where: { id: "default" }, data: { enabled: false } });
    try {
      expect(await readPublicBoard(DEFAULT_BOARD_QUERY)).toBeNull();
      expect(await readPublicNode(publicIdOf.get(ids.pub)!)).toBeNull();
      const preview = await readPublicBoard({ ...DEFAULT_BOARD_QUERY, q: prefix }, { preview: true });
      expect(preview?.filteredTotal).toBe(3);
    } finally {
      await prisma.publicStatusSite.update({ where: { id: "default" }, data: { enabled: true } });
    }
  });

  it("a change of published categories applies to the cached list at once", async () => {
    const query = { ...DEFAULT_BOARD_QUERY, q: prefix, pageSize: 100 };
    expect((await readPublicBoard(query))?.site.metrics).toContain("cpu");
    await prisma.publicStatusSite.update({ where: { id: "default" }, data: { metrics: ["memory"] } });
    try {
      const board = await readPublicBoard(query);
      expect(board?.site.metrics).toEqual(["memory"]);
      expect(board?.nodes.every((node) => Object.keys(node.metrics).every((key) => key === "memory"))).toBe(true);
    } finally {
      await prisma.publicStatusSite.update({ where: { id: "default" }, data: { metrics: ["cpu", "memory", "disk", "network", "traffic", "uptime", "load", "latency", "availability"] } });
    }
  });

  describe("latest metric upsert", () => {
    const serverId = ids.metrics;
    const t0 = new Date("2026-10-13T00:00:00.000Z");
    const at = (seconds: number) => new Date(t0.getTime() + seconds * 1000);
    const sample = (seconds: number, rx: bigint | null, tx: bigint | null, extra: Partial<LatestMetricInput> = {}, iface = "eth0"): LatestMetricInput => ({
      serverId,
      checkedAt: at(seconds),
      online: true,
      intervalSeconds: 300,
      metrics: { sampledAt: at(seconds), source: "ssh", values: values(rx, tx, iface) },
      ...extra,
    });
    const read = () => prisma.serverMetricLatest.findUniqueOrThrow({ where: { serverId } });

    it("nulls out-of-range int and bigint fields and keeps the other hosts in the batch", async () => {
      const invalid = sample(10, BigInt("9223372036854775808"), null, { serverId: ids.hidden });
      Object.assign(invalid.metrics!.values, { cpuCores: 2 ** 31, memTotalMb: 2 ** 40, processCount: 2 ** 31 });
      invalid.intervalSeconds = 2 ** 31;
      await expect(writeLatestMetrics([invalid, sample(10, null, null, { serverId: ids.unpub })])).resolves.toBe(2);
      expect(await prisma.serverMetricLatest.findUniqueOrThrow({ where: { serverId: ids.hidden } })).toMatchObject({
        cpuUsage: 10, cpuCores: null, memTotalMb: null, processCount: null, intervalSeconds: null, netRxBytes: null, periodStart: null,
      });
      expect(await prisma.serverMetricLatest.findUniqueOrThrow({ where: { serverId: ids.unpub } })).toMatchObject({
        cpuCores: 2, periodStart: null, periodSince: null,
      });
    });

    it("isolates a PostgreSQL data error while refreshing the healthy member of the same batch", async () => {
      // A stored monthly total plus the incoming delta can exceed BIGINT even if both samples fit.
      await writeLatestMetrics([sample(20, BigInt(1), BigInt(1), { serverId: ids.hidden })]);
      await prisma.serverMetricLatest.update({ where: { serverId: ids.hidden }, data: { periodRxBytes: BigInt("9223372036854775807") } });
      const bad = sample(21, BigInt(2), BigInt(2), { serverId: ids.hidden });
      const good = sample(21, BigInt(2), BigInt(2), { serverId: ids.unpub });
      await expect(writeLatestMetrics([bad, good])).resolves.toBe(1);
      expect(await prisma.serverMetricLatest.findUniqueOrThrow({ where: { serverId: ids.unpub } })).toMatchObject({ metricsAt: at(21) });
      const job = await prisma.job.create({ data: {
        type: "health.sample", title: "sampling", payload: {}, status: "RUNNING",
        workerId: prefix, attempts: 1, leaseExpiresAt: new Date(Date.now() + 60_000),
      } });
      try {
        const valid = sample(22, BigInt(3), BigInt(3), { serverId: ids.unpub });
        const claim = { jobId: job.id, workerId: prefix, attempts: 1, signal: new AbortController().signal };
        await expect(writeLatestMetrics([bad, valid], claim)).resolves.toBe(1);
        expect(await prisma.serverMetricLatest.findUniqueOrThrow({ where: { serverId: ids.unpub } })).toMatchObject({ metricsAt: at(22) });
      } finally {
        await prisma.job.delete({ where: { id: job.id } });
      }
    });

    beforeAll(async () => {
      await prisma.serverMetricLatest.deleteMany({ where: { serverId } });
    });

    it("first sample: no rate yet, period counting starts", async () => {
      await writeLatestMetrics([sample(0, BigInt(1_000_000), BigInt(2_000_000), { probe: { at: at(0), ok: true, latencyMs: 12.5 } })]);
      const row = await read();
      expect(row.metricsAt?.toISOString()).toBe(t0.toISOString());
      expect(row.rxRateBps).toBeNull();
      expect(row.periodRxBytes).toBe(BigInt(0));
      expect(row.periodSince?.toISOString()).toBe(t0.toISOString());
      expect(row.periodStart?.toISOString()).toBe(startOfMonthInAppTimeZone(t0).toISOString());
      expect(row).toMatchObject({ probeOk: true, probeLatencyMs: 12.5, metricsSource: "ssh", online: true });
    });

    it("second sample: rate in bytes per second and the delta counted", async () => {
      await writeLatestMetrics([sample(300, BigInt(1_300_000), BigInt(2_150_000))]);
      const row = await read();
      expect(row.rxRateBps).toBe(1000);
      expect(row.txRateBps).toBe(500);
      expect(row.rateIntervalSeconds).toBe(300);
      expect(row.periodRxBytes).toBe(BigInt(300_000));
      expect(row.periodTxBytes).toBe(BigInt(150_000));
      // The probe of the first verdict is kept (no newer probe).
      expect(row.probeLatencyMs).toBe(12.5);
    });

    it("re-sending the same or an older sample changes nothing", async () => {
      await writeLatestMetrics([sample(300, BigInt(9_999_999), BigInt(9_999_999)), sample(100, BigInt(1), BigInt(1))]);
      const row = await read();
      expect(row.netRxBytes).toBe(BigInt(1_300_000));
      expect(row.periodRxBytes).toBe(BigInt(300_000));
    });

    it("a counter reset (reboot) gives no rate and counts the new counter", async () => {
      await writeLatestMetrics([sample(600, BigInt(50_000), BigInt(10_000))]);
      const row = await read();
      expect(row.rxRateBps).toBeNull();
      expect(row.txRateBps).toBeNull();
      expect(row.periodRxBytes).toBe(BigInt(350_000));
      expect(row.periodTxBytes).toBe(BigInt(160_000));
    });

    it("a long gap gives no rate (no long-run average) but still counts traffic", async () => {
      await writeLatestMetrics([sample(600 + 3_600, BigInt(150_000), BigInt(20_000))]);
      const row = await read();
      expect(row.rxRateBps).toBeNull();
      expect(row.periodRxBytes).toBe(BigInt(450_000));
    });

    it("an interface change contributes neither rate nor traffic", async () => {
      await writeLatestMetrics([sample(4_500, BigInt(5_000_000), BigInt(5_000_000), {}, "ens3")]);
      const row = await read();
      expect(row.rxRateBps).toBeNull();
      expect(row.periodRxBytes).toBe(BigInt(450_000));
      expect(row.netIface).toBe("ens3");
    });

    it("an offline verdict keeps the last metrics and updates the verdict", async () => {
      await writeLatestMetrics([{ serverId, checkedAt: at(4_800), online: false, offlineReason: "unreachable", intervalSeconds: 300, probe: { at: at(4_800), ok: false, latencyMs: null } }]);
      const row = await read();
      expect(row).toMatchObject({ online: false, offlineReason: "unreachable", probeOk: false, probeLatencyMs: null, cpuUsage: 10 });
      expect(row.metricsAt?.toISOString()).toBe(at(4_500).toISOString());
      // An older verdict cannot override a newer one.
      await writeLatestMetrics([{ serverId, checkedAt: at(4_700), online: true, intervalSeconds: 300 }]);
      expect((await read()).online).toBe(false);
    });

    it("a new month restarts the period counters", async () => {
      const nextMonth = new Date(startOfMonthInAppTimeZone(t0).getTime() + 40 * 86_400_000);
      await writeLatestMetrics([{ ...sample(0, BigInt(5_100_000), BigInt(5_100_000), {}, "ens3"), checkedAt: nextMonth, metrics: { sampledAt: nextMonth, source: "agent", values: values(BigInt(5_100_000), BigInt(5_100_000), "ens3") } }]);
      const row = await read();
      expect(row.periodRxBytes).toBe(BigInt(0));
      expect(row.periodSince?.toISOString()).toBe(nextMonth.toISOString());
      expect(row.metricsSource).toBe("agent");
    });

    it("rows for servers that no longer exist are skipped, not fatal", async () => {
      await expect(writeLatestMetrics([{ serverId: `${prefix}-missing`, checkedAt: t0, online: true, intervalSeconds: 60 }])).resolves.toBe(0);
    });

    it("keeps what the node is when a newer sample lacks it; counts follow every sample", async () => {
      expect(await read()).toMatchObject({ arch: "x86_64", kernelVersion: "6.8.0-45-generic", osName: "Ubuntu 24.04.1 LTS", cpuModel: "AMD EPYC 7763", virtualization: "kvm", processCount: 120, tcpConnections: 40, udpConnections: 5 });
      // A later sample from an Agent installed before host facts existed.
      const later = new Date(startOfMonthInAppTimeZone(t0).getTime() + 41 * 86_400_000);
      const bare: NormalizedMetrics = { ...values(BigInt(5_200_000), BigInt(5_200_000), "ens3"), arch: null, kernelVersion: null, osName: null, cpuModel: null, virtualization: null, processCount: null, tcpConnections: null, udpConnections: null };
      await writeLatestMetrics([{ serverId, checkedAt: later, online: true, intervalSeconds: 300, metrics: { sampledAt: later, source: "agent", values: bare } }]);
      const row = await read();
      expect(row).toMatchObject({ arch: "x86_64", kernelVersion: "6.8.0-45-generic", osName: "Ubuntu 24.04.1 LTS", cpuModel: "AMD EPYC 7763", virtualization: "kvm" });
      expect(row).toMatchObject({ processCount: null, tcpConnections: null, udpConnections: null });
      // An older sample cannot bring old facts or counts back.
      await writeLatestMetrics([{ serverId, checkedAt: t0, online: true, intervalSeconds: 300, metrics: { sampledAt: t0, source: "ssh", values: { ...values(BigInt(1), BigInt(1)), arch: "aarch64", processCount: 9 } } }]);
      expect(await read()).toMatchObject({ arch: "x86_64", processCount: null });
    });
  });

  describe("history, coverage and rollup", () => {
    const serverId = ids.legacy;
    const now = new Date();
    const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000);

    beforeAll(async () => {
      await prisma.metricSnapshot.deleteMany({ where: { serverId } });
      await prisma.trafficSnapshot.deleteMany({ where: { serverId } });
      const rows = [];
      // 60..35 min ago: online at a 5-minute interval, without probes.
      for (let m = 60; m >= 35; m -= 5) rows.push({ serverId, cpuUsage: 20, memUsage: 30, diskUsage: 40, isOnline: true, createdAt: minutesAgo(m), intervalSeconds: 300 });
      // 35..15 min ago: nothing (sampler stopped).
      // 15..5 min ago: offline with failed probes at a recorded 5-minute interval.
      for (let m = 15; m >= 5; m -= 5) rows.push({ serverId, cpuUsage: 0, memUsage: 0, diskUsage: 0, isOnline: false, createdAt: minutesAgo(m), intervalSeconds: 300, probeStatus: "failed" });
      // 4..1 min ago: online, 1-minute interval, successful probes.
      for (let m = 4; m >= 1; m -= 1) rows.push({ serverId, cpuUsage: 50, memUsage: 60, diskUsage: 70, isOnline: true, createdAt: minutesAgo(m), intervalSeconds: 60, probeStatus: "ok", probeLatencyMs: 10 + m });
      await prisma.metricSnapshot.createMany({ data: rows });
      const traffic = [
        { m: 60, rx: BigInt(0), tx: BigInt(0) },
        { m: 55, rx: BigInt(300_000), tx: BigInt(30_000) },
        { m: 50, rx: BigInt(600_000), tx: BigInt(60_000) },
        { m: 45, rx: BigInt(1_000), tx: BigInt(1_000) }, // reboot
        { m: 40, rx: BigInt(301_000), tx: BigInt(31_000) },
      ];
      await prisma.trafficSnapshot.createMany({ data: traffic.map((row) => ({ source: "server", serverId, iface: "eth0", rxBytes: row.rx, txBytes: row.tx, sampledAt: minutesAgo(row.m) })) });
    });

    it("buckets resources in SQL and leaves offline buckets without values", async () => {
      const rows = await queryResourceBuckets(serverId, minutesAgo(61), now, 60);
      expect(rows.length).toBe(6 + 3 + 4);
      const offline = rows.filter((row) => Number(row.offline) > 0);
      expect(offline.every((row) => row.cpu === null)).toBe(true);
      expect(offline.reduce((sum, row) => sum + Number(row.probe_failed), 0)).toBe(3);
      expect(rows.filter((row) => Number(row.probe_ok) > 0)).toHaveLength(4);
    });

    it("recomputes network rates from counters and drops the reboot step", async () => {
      const rows = await queryNetworkBuckets(serverId, minutesAgo(61), now, 60);
      const rates = rows.map((row) => Math.round(row.rx ?? -1));
      // 55, 50 and 40 minutes ago have rates (300000 B / 300 s = 1000 B/s); 45 is a reset.
      expect(rates).toEqual([1000, 1000, 1000]);
    });

    it("coverage is capped per sample and unknown time stays uncovered", async () => {
      const coverage = await queryCoverage(serverId, minutesAgo(61), now);
      expect(coverage.samples).toBe(13);
      // 5 gaps of 5 min + the 35-min-ago row capped at 10 min,
      // 15→10→5 (10 min), 5-min-ago row capped at 1 min to the next (4 min ago)... ≈ 25+10+10+1+... minutes.
      expect(coverage.covered).toBeGreaterThan(40 * 60);
      expect(coverage.covered).toBeLessThan(55 * 60);
      expect(coverage.onlineCovered).toBeLessThan(coverage.covered);
    });

    it("removes historical online/offline counts immediately when only CPU remains published", async () => {
      const site = await prisma.publicStatusSite.findUniqueOrThrow({ where: { id: "default" } });
      const publicId = publicIdOf.get(ids.legacy)!;
      expect((await readPublicHistory(publicId, "1h"))?.resources?.some((p) => p.offline)).toBe(true);
      await prisma.publicStatusSite.update({ where: { id: site.id }, data: { metrics: ["cpu"] } });
      try {
        const history = await readPublicHistory(publicId, "1h");
        expect(history?.resources?.some((p) => p.cpu === 50)).toBe(true);
        expect(history?.resources?.every((p) => !("online" in p) && !("offline" in p))).toBe(true);
      } finally {
        await prisma.publicStatusSite.update({ where: { id: site.id }, data: { metrics: site.metrics } });
      }
    });

    it("public history: bounded points, gaps, honest latency counts", async () => {
      const history = await readPublicHistory(publicIdOf.get(ids.legacy)!, "1h");
      expect(history).not.toBeNull();
      expect(history!.resources!.length).toBeLessThanOrEqual(720);
      expect(history!.resources!.some((point) => point.cpu === null)).toBe(true);
      expect(history!.latency).toMatchObject({ probes: 7, failed: 3, measured: true });
      expect(history!.coveragePercent).toBeGreaterThan(60);
      expect(history!.coveragePercent).toBeLessThan(95);
    });

    it("the uptime rollup counts covered minutes from real sample times", async () => {
      // A run shortly after midnight in the app timezone splits the 15-minute
      // offline window into yesterday and the 4-minute online window into today.
      const candidateDays = [minutesAgo(15), minutesAgo(0)];
      const uniqueDates = new Map(candidateDays.map((d) => [startOfDayInAppTimeZone(d).getTime(), d]));
      for (const day of uniqueDates.values()) {
        await rollupServerUptimeForDay(day);
      }
      const rows = await prisma.serverUptimeSnapshot.findMany({
        where: { serverId, date: { in: [...uniqueDates.keys()].map((ms) => new Date(ms)) } },
      });
      expect(rows.length).toBeGreaterThanOrEqual(1);
      for (const row of rows) {
        expect(row.onlineMinutes + row.offlineMinutes).toBeLessThanOrEqual(1440);
      }
      expect(rows.reduce((sum, r) => sum + r.checkCount, 0)).toBeGreaterThanOrEqual(1);
      expect(rows.reduce((sum, r) => sum + r.offlineMinutes, 0)).toBeGreaterThan(0);
    });
  });

  it("the sampler writes interval, probe outcome and the latest row together", async () => {
    const serverId = ids.hidden;
    await snapshotHealthOverview({
      total: 1, online: 0, warning: 0, critical: 0, offline: 1,
      servers: [{ serverId, serverName: "x", host: "203.0.113.12", enabled: true, status: "offline", probeStatus: "failed", lastCheck: new Date().toISOString() }],
    }, { intervalSeconds: 120 });
    const sample = await prisma.metricSnapshot.findFirstOrThrow({ where: { serverId }, orderBy: { createdAt: "desc" } });
    expect(sample).toMatchObject({ isOnline: false, intervalSeconds: 120, probeStatus: "failed", probeLatencyMs: null, teamId: teamA });
    const latest = await prisma.serverMetricLatest.findUniqueOrThrow({ where: { serverId } });
    expect(latest).toMatchObject({ online: false, offlineReason: "unreachable", intervalSeconds: 120, probeOk: false });
  });
});
