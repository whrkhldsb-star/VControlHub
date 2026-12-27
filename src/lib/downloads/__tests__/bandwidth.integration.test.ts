// @vitest-environment node
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { changeRelaySpeed, DownloadBandwidthBusy, startDownload } from "../bandwidth";
import { enqueueDownloadExecutionJob, runDownloadExecutionJobWorkerOnce } from "../execution-worker";

vi.mock("@/lib/downloads/reconcile", async original => ({
  ...await original<typeof import("@/lib/downloads/reconcile")>(),
  reconcileStaleRunningDownloadTasks: vi.fn(),
}));

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("customer download rate reservations", () => {
  const key = "DOWNLOAD_MAX_KIB_PER_SECOND_PER_TEAM";
  beforeAll(async () => {
    assertDisposableTestDatabase();
    const customers = ["shared", "other", "paused", "legacy", "adjust", "failed", "unlimited", "deferred"];
    await prisma.team.createMany({ data: customers.map(id => ({ id, name: id, slug: id })) });
    await prisma.server.createMany({ data: customers.map(id => ({
      id, teamId: id, name: id, host: "fixture.invalid", username: "fixture",
    })) });
  });
  beforeEach(() => { vi.stubEnv(key, "100"); });
  afterEach(() => { vi.unstubAllEnvs(); });

  const create = (teamId: string, maxSpeedKb: number | null = null) => prisma.downloadTask.create({
    data: { teamId, serverId: teamId, url: "https://fixture.invalid/item.iso", targetPath: "/drive", maxSpeedKb },
  });
  const start = (task: { id: string; maxSpeedKb: number | null }, aria2Gid: string | null = null) =>
    startDownload(undefined, undefined, task.maxSpeedKb, {
      where: { id: task.id, status: "PENDING", aria2Gid: null },
      data: { status: "RUNNING", aria2Gid },
    });
  const get = (id: string) => prisma.downloadTask.findUniqueOrThrow({ where: { id } });

  it("serializes competing starts, keeps a lower request, and releases bandwidth on settlement", async () => {
    const small = await create("shared", 30);
    expect(await start(small)).toEqual({ count: 1, maxSpeedKb: 30 });
    const a = await create("shared");
    const b = await create("shared", 200);
    const outcomes = await Promise.allSettled([start(a), start(b)]);
    expect(outcomes.find(r => r.status === "fulfilled")?.value).toEqual({ count: 1, maxSpeedKb: 70 });
    expect(outcomes.find(r => r.status === "rejected")?.reason).toBeInstanceOf(DownloadBandwidthBusy);
    const waiting = await prisma.downloadTask.findFirstOrThrow({ where: { teamId: "shared", status: "PENDING" } });
    expect(await start(await create("other", 0))).toEqual({ count: 1, maxSpeedKb: 100 });
    await prisma.downloadTask.update({ where: { id: small.id }, data: { status: "COMPLETED" } });
    expect(await start(waiting)).toEqual({ count: 1, maxSpeedKb: 30 });
  });

  it("holds a paused relay's allocation and clamps requests to remove its speed limit", async () => {
    const relay = await create("paused", 20);
    await start(relay, "relay");
    const paused = await prisma.downloadTask.update({ where: { id: relay.id }, data: { status: "PENDING" } });
    expect(await start(await create("paused", 70))).toEqual({ count: 1, maxSpeedKb: 70 });
    const change = vi.fn(async () => {});
    expect(await changeRelaySpeed(paused, 0, change)).toBe(true);
    expect(change).toHaveBeenCalledWith(30);
    expect((await get(relay.id)).maxSpeedKb).toBe(30);
    await expect(start(await create("paused"))).rejects.toBeInstanceOf(DownloadBandwidthBusy);
  });

  it("keeps both sides of a reallocation covered until the downloader acknowledges it", async () => {
    const relay = await create("adjust", 40);
    await start(relay, "adjust");
    const task = await get(relay.id);
    const atDaemon = async () => { expect((await get(relay.id)).maxSpeedKb).toBe(80); };
    await changeRelaySpeed(task, 80, atDaemon);
    await changeRelaySpeed(task, 10, atDaemon);
    expect((await get(relay.id)).maxSpeedKb).toBe(10);
  });

  it("keeps the larger reservation when a speed increase may have reached the daemon", async () => {
    const relay = await create("failed", 5);
    await start(relay, "failed");
    const task = await get(relay.id);
    const failure = new Error("RPC reply lost");
    await expect(changeRelaySpeed(task, 80, async () => { throw failure; })).rejects.toBe(failure);
    expect(await start(await create("failed"))).toEqual({ count: 1, maxSpeedKb: 20 });
  });

  it("allows unlimited starts when disabled and counts older detached unlimited tasks after activation", async () => {
    vi.stubEnv(key, "0");
    expect(await start(await create("unlimited"))).toEqual({ count: 1, maxSpeedKb: null });
    expect(await start(await create("legacy", 0))).toEqual({ count: 1, maxSpeedKb: 0 });
    vi.stubEnv(key, "100");
    await expect(start(await create("legacy", 1))).rejects.toBeInstanceOf(DownloadBandwidthBusy);
  });

  it("defers a saturated customer's real worker claim without spending a retry or starting a transfer", async () => {
    const id = "deferred";
    await prisma.user.create({ data: { id, username: id, passwordHash: "unused", mustChangePassword: false } });
    await prisma.identityTemplate.create({ data: { id, name: id, permissions: ["storage:write", "server:connect"] } });
    await prisma.teamMember.create({ data: { teamId: id, userId: id, identityTemplateId: id } });
    await prisma.server.update({ where: { id }, data: { managementMode: "AGENT" } });
    await prisma.storageNode.create({ data: { id, teamId: id, serverId: id, name: id, driver: "SFTP", basePath: "/drive" } });
    await start(await create(id));
    const task = await create(id);
    const job = await enqueueDownloadExecutionJob({
      mode: "direct", taskId: task.id, teamId: id, serverId: id, storageNodeId: id, userId: id,
      sourceResolution: { hostname: "fixture.invalid", address: "192.0.2.1", port: 443 },
    });
    expect(await runDownloadExecutionJobWorkerOnce()).toBe(true);
    expect(await get(task.id)).toMatchObject({ status: "PENDING", errorMessage: null, transferManifest: null });
    const waiting = await prisma.job.findUniqueOrThrow({ where: { id: job.id } });
    expect(waiting).toMatchObject({ status: "PENDING", attempts: 0, leaseExpiresAt: null, workerId: null });
    expect(waiting.availableAt.getTime()).toBeGreaterThan(job.availableAt.getTime());
  });
});
