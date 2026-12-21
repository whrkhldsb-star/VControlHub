// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { closeAdvisoryLockPoolForTests } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { listOperationTaskResult } from "@/lib/operation-task/service";
import { enqueueQuickServiceJob } from "@/lib/quick-service/job-worker";
import { readQuickServiceJobStates } from "@/lib/quick-service/job-status-query";
import { requireJobForEvents } from "../event-access";
import { QUICK_SERVICE_JOB_TYPE } from "../quick-service-target";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("live access to server-targeted jobs", () => {
  const id = randomUUID();
  const session: SessionPayload = {
    userId: id, username: id, roles: [], permissions: ["task:read"], currentTeamId: id, mustChangePassword: false,
  };
  const owner = { teamId: id, createdBy: id };
  const list = () => listOperationTaskResult({ limit: 20 }, session);
  beforeAll(async () => {
    assertDisposableTestDatabase();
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

  it("checks live grants on every download attempt's journal, list and totals", async () => {
    const task = await prisma.downloadTask.create({ data: { ...owner, serverId: id, url: "https://example.test/file", targetPath: "/file" } });
    const data = { ...owner, type: "download.execute", title: id, targetServerId: id, payload: { taskId: task.id } };
    const first = await prisma.job.create({ data: { ...data, status: "FAILED", events: { create: { type: "failed", message: "retry" } } } });
    const retry = await prisma.job.create({ data });
    await prisma.downloadTask.update({ where: { id: task.id }, data: { jobId: retry.id } });
    const grant = { userId: id, serverId: id };
    try {
      await expect(requireJobForEvents(first.id, session)).resolves.toMatchObject({ id: first.id });
      await expect(requireJobForEvents(retry.id, session)).resolves.toMatchObject({ id: retry.id });
      const visible = await list();
      expect(visible.tasks.map(row => row.sourceId)).toContain(first.id);
      expect(visible.counts).toMatchObject({ all: 2, failed: 1 });
      await prisma.userServerAccess.create({ data: { ...grant, canRead: false } });
      await expect(requireJobForEvents(first.id, session)).rejects.toMatchObject({ status: 404 });
      await expect(requireJobForEvents(retry.id, session)).rejects.toMatchObject({ status: 404 });
      const revoked = await list();
      expect(revoked.tasks).toEqual([]);
      expect(revoked.counts).toMatchObject({ all: 0, failed: 0 });
    } finally {
      await prisma.userServerAccess.deleteMany({ where: grant });
      await prisma.downloadTask.delete({ where: { id: task.id } });
      await prisma.job.deleteMany({ where: { teamId: id } });
    }
  });

  it("hides remote work without a target even from its requester", async () => {
    const types = ["download.execute", QUICK_SERVICE_JOB_TYPE, "vps_backup.create", "vps-backup.create"];
    const unbound = types.map(type => ({ type, payload: {} }));
    // The server a job names in its payload was deleted: the foreign key went, the payload kept it.
    const deleted = [...types, "playbook.run"].map(type => ({ type, payload: { serverId: randomUUID(), instanceKey: id } }));
    const jobs = await Promise.all([...unbound, ...deleted].map(({ type, payload }) =>
      prisma.job.create({ data: { ...owner, type, title: id, payload } })));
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

  it("checks the target's grants on every surface and keeps a deleted server's jobs hidden", async () => {
    const payload = { action: "start" as const, slug: id, instanceKey: id, serverId: id };
    const { job } = await enqueueQuickServiceJob({ title: id, ...owner, payload });
    expect(job.targetServerId).toBe(id);
    const local = await prisma.job.create({ data: { ...owner, type: QUICK_SERVICE_JOB_TYPE, title: id, payload: { slug: id, instanceKey: "hub-host" } } });
    // Prove that the FK is authoritative even when history has a scrubbed payload.
    await prisma.job.update({ where: { id: job.id }, data: { payload: { slug: id } } });
    const ids = [job.id, local.id];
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
