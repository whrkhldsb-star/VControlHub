// @vitest-environment node
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { closeAdvisoryLockPoolForTests } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { listOperationTaskResult } from "@/lib/operation-task/service";
import { enqueueQuickServiceJob } from "@/lib/quick-service/job-worker";
import { readQuickServiceJobStates } from "@/lib/quick-service/job-status-query";
import { requireJobForEvents } from "../event-access";
import { QUICK_SERVICE_JOB_TYPE } from "../quick-service-target";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("live access to server-targeted jobs", () => {
  const id = randomUUID();
  const session: SessionPayload = {
    userId: id, username: id, roles: [], permissions: ["task:read"], currentTeamId: id, mustChangePassword: false,
  };
  const owner = { teamId: id, createdBy: id };
  const list = () => listOperationTaskResult({ limit: 20 }, session);
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!);
    if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || !/test|_ci/.test(url.pathname)) {
      throw new Error("requires an isolated loopback test database");
    }
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await prisma.user.create({ data: { id, username: id, passwordHash: "fixture" } });
    await prisma.server.create({ data: { id, teamId: id, name: id, host: "visibility.invalid", username: "fixture" } });
  });
  afterAll(async () => {
    await prisma.job.deleteMany({ where: { teamId: id } });
    await prisma.server.deleteMany({ where: { id } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.team.deleteMany({ where: { id } });
    await closeAdvisoryLockPoolForTests();
    await prisma.$disconnect();
  });

  it("backfills superseded download attempts and checks live grants on the journal, list and totals", async () => {
    const task = await prisma.downloadTask.create({ data: { ...owner, serverId: id, url: "https://example.test/file", targetPath: "/file" } });
    const data = { ...owner, type: "download.execute", title: id, payload: { taskId: task.id } };
    const first = await prisma.job.create({ data: { ...data, status: "FAILED", events: { create: { type: "failed", message: "retry" } } } });
    await prisma.downloadTask.update({ where: { id: task.id }, data: { jobId: first.id } });
    const retry = await prisma.job.create({ data });
    await prisma.downloadTask.update({ where: { id: task.id }, data: { jobId: retry.id } });
    const grant = { userId: id, serverId: id };
    try {
      await expect(requireJobForEvents(first.id, session)).rejects.toMatchObject({ status: 404 });
      await expect(requireJobForEvents(retry.id, session)).resolves.toMatchObject({ id: retry.id });
      expect((await list()).counts.all).toBe(1);
      const migration = readFileSync("prisma/migrations/20261212150000_backfill_download_job_target_server_id/migration.sql", "utf8");
      // Limit this deployment statement to the fixture while other suites share the database.
      const backfill = () => prisma.$executeRawUnsafe(migration.trim().slice(0, -1) + ' AND j."teamId" = $1', id);
      expect(await backfill()).toBe(2);
      expect(await backfill()).toBe(0);
      await expect(requireJobForEvents(first.id, session)).resolves.toMatchObject({ id: first.id });
      const visible = await list();
      expect(visible.tasks.map(row => row.sourceId)).toContain(first.id);
      expect(visible.counts).toMatchObject({ all: 2, failed: 1 });
      await prisma.userServerAccess.create({ data: { ...grant, canRead: false } });
      await expect(requireJobForEvents(first.id, session)).rejects.toMatchObject({ status: 404 });
      const revoked = await list();
      expect(revoked.tasks).toEqual([]);
      expect(revoked.counts).toMatchObject({ all: 0, failed: 0 });
    } finally {
      await prisma.userServerAccess.deleteMany({ where: grant });
      await prisma.downloadTask.delete({ where: { id: task.id } });
      await prisma.job.deleteMany({ where: { teamId: id } });
    }
  });

  it("hides unbound remote history even from its requester", async () => {
    const types = ["download.execute", QUICK_SERVICE_JOB_TYPE, "vps_backup.create", "vps-backup.create"];
    const jobs = await Promise.all(types.map(type => prisma.job.create({ data: { ...owner, type, title: id, payload: {} } })));
    try {
      for (const job of jobs) await expect(requireJobForEvents(job.id, session)).rejects.toMatchObject({ status: 404 });
      expect(await readQuickServiceJobStates(jobs.map(job => job.id), session)).toEqual([]);
      const page = await list();
      expect(page.tasks).toEqual([]);
      expect(page.counts.all).toBe(0);
    } finally {
      await prisma.job.deleteMany({ where: { teamId: id } });
    }
  });

  it("checks legacy download and VPS payload targets against the reader's current grants", async () => {
    const jobs = await Promise.all(["download.execute", "vps_backup.create", "vps-backup.create"].map(type =>
      prisma.job.create({ data: { ...owner, type, title: id, payload: { serverId: id } } })));
    const grant = { userId: id, serverId: id };
    try {
      for (const job of jobs) await expect(requireJobForEvents(job.id, session)).resolves.toMatchObject({ id: job.id });
      expect((await list()).counts.all).toBe(jobs.length);
      await prisma.userServerAccess.create({ data: { ...grant, canRead: false } });
      for (const job of jobs) await expect(requireJobForEvents(job.id, session)).rejects.toMatchObject({ status: 404 });
      expect(await list()).toMatchObject({ tasks: [], counts: { all: 0 } });
    } finally {
      await prisma.userServerAccess.deleteMany({ where: grant });
      await prisma.job.deleteMany({ where: { teamId: id } });
    }
  });

  it("checks the FK and legacy payload on every surface after a grant changes", async () => {
    const payload = { action: "start" as const, slug: id, instanceKey: id, serverId: id };
    const { job } = await enqueueQuickServiceJob({ title: id, ...owner, payload });
    expect(job.targetServerId).toBe(id);
    const legacy = await prisma.job.create({ data: { ...owner, type: QUICK_SERVICE_JOB_TYPE, title: id, payload } });
    const byInstance = await prisma.job.create({ data: {
      ...owner, type: QUICK_SERVICE_JOB_TYPE, title: id, payload: { slug: id, instanceKey: id },
    } });
    const local = await prisma.job.create({ data: { ...owner, type: QUICK_SERVICE_JOB_TYPE, title: id, payload: { slug: id, instanceKey: "hub-host" } } });
    // Prove that the FK is authoritative even when history has a scrubbed payload.
    await prisma.job.update({ where: { id: job.id }, data: { payload: { slug: id } } });
    const ids = [job.id, legacy.id, byInstance.id, local.id];
    const check = async (allowed: string[]) => {
      const states = await readQuickServiceJobStates(ids, session);
      expect(states.map(row => row.id).sort()).toEqual([...allowed].sort());
      const result = await list();
      expect(result.tasks.map(row => row.sourceId).sort()).toEqual([...allowed].sort());
      expect(result.counts.all).toBe(allowed.length);
      for (const jobId of ids) {
        const access = requireJobForEvents(jobId, session);
        if (allowed.includes(jobId)) await expect(access).resolves.toMatchObject({ id: jobId });
        else await expect(access).rejects.toMatchObject({ status: 404 });
      }
    };
    await check(ids);
    await prisma.userServerAccess.create({ data: { userId: id, serverId: id, canRead: true, canConnect: false } });
    await check([local.id]);
    await prisma.userServerAccess.update({ where: { userId_serverId: { userId: id, serverId: id } }, data: { canRead: false, canConnect: true } });
    await check([local.id]);
    await prisma.userServerAccess.deleteMany({ where: { userId: id } });
    await check(ids);
    await prisma.job.update({ where: { id: job.id }, data: { payload } });
    await prisma.server.delete({ where: { id } });
    expect((await prisma.job.findUniqueOrThrow({ where: { id: job.id } })).targetServerId).toBeNull();
    await check([local.id]);
  });
});
