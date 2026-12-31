// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { cancelJob, claimNextJob, completeJob, failJob, failJobTerminal, heartbeatJob, recoverStaleRunningJobs } from "../service";
import { defineJob, defineSweep } from "../runner";
import type { Claim } from "../claim-context";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("durable queue PostgreSQL contention", () => {
  const prefix = `queue-audit-${randomUUID()}`;
  let fixturesCreated = false;
  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.user.create({ data: { id: prefix, username: prefix, passwordHash: "not-a-login-hash" } });
    await prisma.storageNode.create({ data: { id: prefix, name: prefix, driver: "LOCAL", basePath: "/nonexistent-queue-fixture" } });
    await prisma.server.create({ data: { id: prefix, name: prefix, host: "queue.invalid", username: "root" } });
    fixturesCreated = true;
  });
  beforeEach(async () => {
    vi.stubEnv("JOB_PRIORITY_AGING_SECONDS", "60");
    vi.stubEnv("JOB_MAX_CONCURRENT_GLOBAL", "0");
    vi.stubEnv("JOB_MAX_CONCURRENT_PER_TEAM", "0");
    vi.stubEnv("JOB_MAX_CONCURRENT_PER_USER", "0");
    vi.stubEnv("JOB_MAX_CONCURRENT_PER_NODE", "0");
    vi.stubEnv("JOB_MAX_CONCURRENT_PER_SERVER", "0");
    await prisma.job.createMany({ data: Array.from({ length: 40 }, (_,index) => ({
      id: `${prefix}-${index}`, type: prefix, title: `${prefix}-${index}`, payload: {}, maxAttempts: 3,
      createdBy: prefix, targetStorageNodeId: prefix, targetServerId: prefix,
    })) });
  });
  afterEach(async () => {
    await prisma.job.deleteMany({ where: { type: { in: [prefix, `${prefix}-other`] } } });
    vi.unstubAllEnvs();
  });
  afterAll(async () => {
    if (fixturesCreated) {
      await prisma.storageNode.delete({ where: { id: prefix } });
      await prisma.server.delete({ where: { id: prefix } });
      await prisma.user.delete({ where: { id: prefix } });
    }
  });
  const claim = (workerId: string) => claimNextJob({ workerId, types: [prefix] });

  // Completion appends its event asynchronously. Check the winning worker before cleanup can delete the job.
  async function expectCompletion(workerId: string, type = prefix) {
    await expect.poll(() => prisma.jobEvent.findMany({
      where: { job: { type }, type: "completed" }, select: { workerId: true },
    })).toEqual([{ workerId }]);
  }

  it("does not claim through an old capacity waiter after a worker restart", async () => {
    vi.stubEnv("JOB_MAX_CONCURRENT_GLOBAL", "1");
    const run = vi.fn(async () => ({ result: true }));
    const worker = defineJob({
      type: prefix, workerId: "restarted", intervalMs: 60_000, delayFirstTick: true, leaseMs: 30_000, run,
    });
    let old: Promise<boolean> | undefined;
    try {
      await prisma.$transaction(async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(45085, 0)`;
        old = worker.runNext();
        await expect.poll(async () => {
          const [row] = await tx.$queryRaw<Array<{ waiting: boolean }>>`
            SELECT EXISTS (SELECT FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
              AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting
          `;
          return row?.waiting;
        }).toBe(true);
        worker.stop();
        await worker.startWorker();
      });
      expect(await old).toBe(false);
      expect(run).not.toHaveBeenCalled();
      expect(await prisma.job.count({ where: { type: prefix, attempts: { gt: 0 } } })).toBe(0);
      expect(await worker.runNext()).toBe(true);
      await expectCompletion("restarted");
    } finally {
      worker.stop();
      await old;
    }
  });

  it.each(["reclaim", "cancel"])("blocks stale runner cleanup after a concurrent %s", async action => {
    const workerId = "reused-worker";
    const entered = Promise.withResolvers<Claim>();
    const release = Promise.withResolvers<void>();
    const afterComplete = vi.fn();
    const runner = defineJob({
      type: prefix, workerId, intervalMs: 1_000, leaseMs: 30_000,
      async run(context) {
        entered.resolve(context.claim);
        await release.promise;
        return { result: { late: true }, afterComplete };
      },
    });
    const tick = runner.runOnce();
    const token = await entered.promise;
    try {
      expect(token).toMatchObject({ workerId, attempts: 1 });
      if (action === "reclaim") {
        await prisma.job.update({ where: { id: token.id }, data: { leaseExpiresAt: new Date(0), priority: 100 } });
        expect(await claim(workerId)).toMatchObject({ id: token.id, workerId, attempts: 2 });
      } else {
        expect(await cancelJob(token.id, { roles: ["admin"], userId: prefix, currentTeamId: null })).toEqual({ count: 1 });
      }
    } finally {
      release.resolve();
      await tick;
    }
    expect(afterComplete).not.toHaveBeenCalled();
    const row = await prisma.job.findUniqueOrThrow({ where: { id: token.id } });
    expect(row.status).toBe(action === "reclaim" ? "RUNNING" : "CANCELLED");
    expect(row.result).toBeNull();
  });

  it.each(["PER_USER", "PER_NODE", "PER_SERVER"])("claims eligible work beyond a saturated %s backlog", async (scope) => {
    vi.stubEnv(`JOB_MAX_CONCURRENT_${scope}`, "1");
    const busy = (await claim("busy-owner"))!;
    expect(busy).not.toBeNull();
    const free = await prisma.job.create({ data: { type: prefix, title: "eligible tail", payload: {}, priority: -1 } });
    const next = await claim("available-worker");
    expect(next?.id).toBe(free.id);
  });

  it("shares a customer's slot across creators and workers while other customers and platform jobs proceed", async () => {
    vi.stubEnv("JOB_MAX_CONCURRENT_PER_TEAM", "1");
    const busy = `${prefix}-busy`;
    const idle = `${prefix}-idle`;
    await prisma.team.createMany({ data: [busy, idle].map(id => ({ id, slug: id, name: id })) });
    await prisma.job.updateMany({ where: { type: prefix }, data: { teamId: busy, priority: 100 } });
    const requests = Array.from({ length: 12 }, (_, index) => claim(`worker-${index}`));
    const claimed = (await Promise.all(requests)).filter(job => job !== null);
    expect(claimed).toHaveLength(1);
    const first = claimed[0]!;
    // The same customer is full even for another worker type or work without a creator.
    await prisma.job.updateMany({ where: { type: prefix, status: "PENDING" }, data: { createdBy: null } });
    const anotherType = `${prefix}-other`;
    const otherWorker = () => claimNextJob({ workerId: "other-worker", types: [anotherType] });
    await prisma.job.createMany({ data: [busy, idle, null, null].map((teamId, index) => ({
      teamId, type: anotherType, title: "competing work", priority: 4 - index, payload: {},
    })) });
    expect(await otherWorker()).toMatchObject({ teamId: idle });
    expect(await otherWorker()).toMatchObject({ teamId: null });
    expect(await otherWorker()).toMatchObject({ teamId: null });
    expect(await otherWorker()).toBeNull();
    expect(await claim("blocked")).toBeNull();
    await prisma.job.update({ where: { id: first.id }, data: { leaseExpiresAt: new Date(0), priority: 200 } });
    expect(await claim("replacement")).toMatchObject({ id: first.id, attempts: 2 });
  });

  it("ages waiting low-priority work ahead of fresh high-priority jobs", async () => {
    const now = new Date();
    await prisma.job.updateMany({ where: { type: prefix }, data: { priority: 10, availableAt: now } });
    const waiting = await prisma.job.create({ data: { type: prefix, title: "old low priority", payload: {}, priority: 0,
      availableAt: new Date(now.getTime() - 11 * 60_000) } });
    expect((await claimNextJob({ workerId: "aging-worker", types: [prefix], now }))?.id).toBe(waiting.id);
  });

  it("prefers an idle owner when eligible jobs have equal effective priority", async () => {
    const now = new Date();
    await prisma.job.updateMany({ where: { type: prefix }, data: { availableAt: now } });
    await claim("busy-owner");
    const idle = await prisma.job.create({ data: { type: prefix, title: "idle owner", payload: {}, availableAt: now } });
    expect((await claimNextJob({ workerId: "fair-worker", types: [prefix], now }))?.id).toBe(idle.id);
  });

  it("keeps a customer's fair share separate from an unassigned creator with the same identifier", async () => {
    const now = new Date();
    await prisma.team.create({ data: { id: prefix, name: prefix, slug: prefix } });
    await prisma.job.updateMany({ where: { type: prefix }, data: { availableAt: now, createdAt: new Date(0) } });
    await claimNextJob({ workerId: "busy-user", types: [prefix], now });
    const customer = await prisma.job.create({ data: { type: prefix, title: "idle customer", teamId: prefix, payload: {}, availableAt: now } });
    expect((await claimNextJob({ workerId: "free", types: [prefix], now }))?.id).toBe(customer.id);
  });

  it("leaves named users and nodes eligible beside a running job with neither identifier", async () => {
    vi.stubEnv("JOB_MAX_CONCURRENT_PER_USER", "1");
    vi.stubEnv("JOB_MAX_CONCURRENT_PER_NODE", "1");
    await prisma.job.create({ data: {
      type: prefix, title: "platform", status: "RUNNING", payload: {}, leaseExpiresAt: new Date(Date.now() + 60_000),
    } });
    expect(await claim("same-worker")).toMatchObject({ createdBy: prefix, targetStorageNodeId: prefix });
    expect(await claim("same-worker")).toBeNull();
  });

  it.each(["GLOBAL", "PER_USER", "PER_NODE", "PER_SERVER"])("enforces the %s cap across simultaneous executors", async (scope) => {
    const existing = scope === "GLOBAL" ? await prisma.job.count({ where: { status: "RUNNING" } }) : 0;
    vi.stubEnv(`JOB_MAX_CONCURRENT_${scope}`, String(existing + 1));
    const results = await Promise.all(Array.from({ length: 12 }, (_, index) => claim(`${prefix}-worker-${index}`)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await prisma.job.count({ where: { type: prefix, status: "RUNNING" } })).toBe(1);
  });

  // Every claim stamps a lease, and the upgrade gave each RUNNING row of an earlier release an expired one: a RUNNING
  // row without a lease is work nobody holds, and neither the caps nor a sweep's single attempt wait for it.
  it.each(["GLOBAL", "PER_USER", "PER_NODE", "PER_SERVER"])("counts only RUNNING jobs that hold a lease against the %s cap", async (scope) => {
    const existing = scope === "GLOBAL" ? await prisma.job.count({ where: { status: "RUNNING", leaseExpiresAt: { gte: new Date() } } }) : 0;
    vi.stubEnv(`JOB_MAX_CONCURRENT_${scope}`, String(existing + 1));
    await prisma.job.update({ where: { id: `${prefix}-0` }, data: { status: "RUNNING", attempts: 1, workerId: "unleased" } });
    expect(await claim("available-worker")).toMatchObject({ type: prefix, status: "RUNNING", workerId: "available-worker" });
  });

  it("defers a sweep without creating an orphan when all global slots are in use", async () => {
    vi.stubEnv("JOB_MAX_CONCURRENT_GLOBAL", "1");
    const run = vi.fn(async () => ({ swept: true }));
    const type = prefix + "-other";
    const sweep = defineSweep({ type, title: "sweep", workerId: "sweeper", lockNamespace: type,
      intervalMs: 60_000, leaseMs: 30_000, keepLatest: 5, expiredMessage: () => "expired", run });
    const busy = (await claim("busy"))!;
    await sweep.runOnce();
    expect(run).not.toHaveBeenCalled();
    expect(await prisma.job.count({ where: { type } })).toBe(0);
    await prisma.job.update({ where: { id: busy.id }, data: { leaseExpiresAt: new Date(0) } });
    expect(await sweep.runOnce()).toEqual({ swept: true });
    await expectCompletion("sweeper", type);
  });

  it("starts a sweep beside a RUNNING row of its type that holds no lease", async () => {
    const run = vi.fn(async () => ({ swept: true }));
    const sweep = defineSweep({ type: `${prefix}-sweep`, title: "sweep", workerId: "sweeper", lockNamespace: `${prefix}-sweep`,
      intervalMs: 60_000, leaseMs: 30_000, keepLatest: 5, expiredMessage: () => "expired", run });
    await prisma.job.create({ data: { type: `${prefix}-sweep`, title: "unleased", payload: {}, status: "RUNNING", attempts: 1, maxAttempts: 1 } });
    try {
      expect(await sweep.runOnce()).toEqual({ swept: true });
      expect(run).toHaveBeenCalledOnce();
      await expectCompletion("sweeper", `${prefix}-sweep`);
    } finally {
      await prisma.job.deleteMany({ where: { type: `${prefix}-sweep` } });
    }
  });

  it("reclaims an expired lease even when its former owner occupied the concurrency slot", async () => {
    vi.stubEnv("JOB_MAX_CONCURRENT_PER_USER", "1");
    vi.stubEnv("JOB_MAX_CONCURRENT_PER_NODE", "1");
    const first = (await claim("crashed-worker"))!;
    expect(first).not.toBeNull();
    const startedAt = new Date("2025-06-30T11:22:33.444Z");
    const payload = { input: { key: "recover" } };
    await prisma.job.update({ where: { id: first.id }, data: { leaseExpiresAt: new Date(0), startedAt, payload, priority: 1 } });
    const reclaimed = await claim("replacement-worker");
    expect(reclaimed).toMatchObject({ id: first.id, attempts: 2, workerId: "replacement-worker", startedAt, payload });
    expect(await heartbeatJob(first.id, "crashed-worker", { attempts: first.attempts })).toEqual({ count: 0 });
    expect(await completeJob(first.id, "crashed-worker", undefined, first.attempts)).toEqual({ count: 0 });
    expect(await completeJob(first.id, "replacement-worker")).toEqual({ count: 1 });
    expect(await completeJob(first.id, "replacement-worker")).toEqual({ count: 0 });
    await expectCompletion("replacement-worker");
  });

  it("fences old heartbeats and terminal callbacks after the same worker reclaims its job", async () => {
    const workerId = "same-worker";
    const first = (await claim(workerId))!;
    await prisma.job.update({ where: { id: first.id }, data: { leaseExpiresAt: new Date(0), priority: 100 } });
    expect(await heartbeatJob(first.id, workerId, { attempts: first.attempts })).toEqual({ count: 0 });

    // Schedule a legacy callback in the original worker's async context.
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; })
      .then(() => completeJob(first.id, workerId));
    const second = (await claim(workerId))!;
    expect(second).toMatchObject({ id: first.id, attempts: first.attempts + 1 });
    release();
    expect(await delayed).toEqual({ count: 0 });
    expect(await heartbeatJob(first.id, workerId, { attempts: first.attempts })).toEqual({ count: 0 });
    expect(await failJob(first.id, workerId, "retry", { attempts: first.attempts })).toEqual({ count: 0 });
    expect(await failJobTerminal(first.id, workerId, "terminal", { attempts: first.attempts })).toEqual({ count: 0 });
    expect(await completeJob(first.id, workerId, undefined, first.attempts)).toEqual({ count: 0 });
    expect(await completeJob(second.id, workerId, undefined, second.attempts)).toEqual({ count: 1 });
    await expectCompletion(workerId);
  });

  it("settles a RUNNING job only under a live lease, whatever its attempt", async () => {
    // No writer leaves a RUNNING job without a lease, at attempt zero or any other; such a row is nobody's to finish.
    const unleased = await prisma.job.update({ where: { id: `${prefix}-0` }, data: { status: "RUNNING", workerId: "ticker", attempts: 0 } });
    expect(await completeJob(unleased.id, "ticker", undefined, 0)).toEqual({ count: 0 });
    expect(await failJobTerminal(unleased.id, "ticker", "late", { attempts: 0 })).toEqual({ count: 0 });
    expect(await prisma.job.findUniqueOrThrow({ where: { id: unleased.id } })).toMatchObject({ status: "RUNNING" });
  });

  it("recovers an interrupted job once and fences late completion from its old worker", async () => {
    const first = (await claim("crashed-worker"))!;
    await prisma.job.update({ where: { id: first.id }, data: { leaseExpiresAt: new Date(0) } });
    const options = { staleBefore: new Date("2001-01-01"), now: new Date("2001-01-01") };
    const recovered = await recoverStaleRunningJobs(options);
    expect(recovered.recovered).toContain(first.id);
    expect((await recoverStaleRunningJobs(options)).recovered).not.toContain(first.id);
    expect(await completeJob(first.id, "crashed-worker")).toEqual({ count: 0 });
    const replacement = await claim("replacement-worker");
    expect(replacement?.id).toBe(first.id);
    expect(await completeJob(first.id, "replacement-worker")).toEqual({ count: 1 });
    await expectCompletion("replacement-worker");
  });
});
