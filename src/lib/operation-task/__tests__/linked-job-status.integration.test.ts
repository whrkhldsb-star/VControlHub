// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TeamSession } from "@/lib/auth/team-scope";
import { failedTaskSummary } from "@/lib/dashboard/attention-queries";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import type { OperationTaskStatus } from "../dto";
import { listOperationTaskResult } from "../service";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("linked task outcomes", () => {
  const prefix = `tasks-${randomUUID()}`;
  const owner = { createdBy: prefix, teamId: prefix };
  const reader: TeamSession = { userId: prefix, currentTeamId: prefix, roles: [], permissions: ["task:read", "server:read"] };
  const current = `${prefix}-target`;
  const legacy = `${prefix}-payload`;
  const cancelled = `${prefix}-cancelled`;

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id: prefix, slug: prefix, name: prefix } });
    await prisma.user.create({ data: { id: prefix, username: prefix, passwordHash: "not-a-login-hash" } });
    await prisma.server.create({ data: { id: prefix, teamId: prefix, name: prefix, host: "tasks.invalid", username: "fixture" } });
    for (const id of [current, legacy, cancelled]) {
      await prisma.job.create({ data: {
        ...owner, id, type: "vps-backup.create", title: id, payload: { serverId: prefix },
        targetServerId: id === legacy ? null : prefix, status: id === cancelled ? "CANCELLED" : "FAILED",
        vpsBackupRecord: { create: { serverId: prefix, backupType: "full", status: "COMPLETED" } },
        events: { create: { type: "claimed", message: "claimed" } },
      } });
    }
  });

  afterAll(async () => {
    await prisma.job.deleteMany({ where: owner });
    await prisma.server.deleteMany({ where: { id: prefix } });
    await prisma.user.deleteMany({ where: { id: prefix } });
    await prisma.team.deleteMany({ where: { id: prefix } });
    await prisma.$disconnect();
  });

  async function vpsResults(session: TeamSession) {
    const all = await listOperationTaskResult({}, session);
    const completed = await listOperationTaskResult({ status: "completed" }, session);
    const failed = await listOperationTaskResult({ status: "failed" }, session);
    const stopped = await listOperationTaskResult({ status: "cancelled" }, session);
    return {
      listed: Object.fromEntries(all.tasks.map(task => [task.id, task.status])),
      completed: completed.tasks.map(task => task.sourceId).sort(),
      failed: failed.tasks.map(task => task.sourceId).sort(),
      cancelled: stopped.tasks.map(task => task.sourceId).sort(),
      counts: all.counts,
    };
  }

  it("uses a committed VPS completion for targeted and payload-only failures and preserves cancellation", async () => {
    expect(await vpsResults(reader)).toEqual({
      listed: { [`job:${current}`]: "completed", [`job:${legacy}`]: "completed", [`job:${cancelled}`]: "cancelled" },
      completed: [current, legacy].sort(), failed: [], cancelled: [cancelled],
      counts: { all: 3, running: 0, awaitingApproval: 0, failed: 0, rejected: 0 },
    });
    const page = await listOperationTaskResult({ status: "completed", limit: 1 }, reader);
    expect(page.tasks[0]).toMatchObject({ source: "job", eventCount: 1 });
    // The dashboard counted these two completed backups as failures.
    expect(await failedTaskSummary(reader, new Date(Date.now() + 1_000))).toEqual({ count: 0, latest: undefined });
    expect(await failedTaskSummary({ ...reader, permissions: ["task:read"] }, new Date(Date.now() + 1_000)))
      .toMatchObject({ count: 2, latest: { source: "job" } });
  });

  it("keeps visible jobs in their own buckets when the reader loses server:read", async () => {
    expect(await vpsResults({ ...reader, permissions: ["task:read"] })).toEqual({
      listed: { [`job:${current}`]: "failed", [`job:${legacy}`]: "failed", [`job:${cancelled}`]: "cancelled" },
      completed: [], failed: [current, legacy].sort(), cancelled: [cancelled],
      counts: { all: 3, running: 0, awaitingApproval: 0, failed: 2, rejected: 0 },
    });
  });

  it("requires access to the record's own server even when the job target remains visible", async () => {
    const serverId = `${prefix}-restricted`;
    await prisma.server.create({ data: {
      id: serverId, teamId: prefix, name: serverId, host: "restricted.invalid", username: "fixture",
      userAccess: { create: { userId: prefix, canRead: false } },
    } });
    try {
      await prisma.vpsBackupRecord.update({ where: { jobId: current }, data: { serverId } });
      expect(await vpsResults(reader)).toMatchObject({
        completed: [legacy], failed: [current], counts: { all: 3, failed: 1 },
      });
    } finally {
      await prisma.vpsBackupRecord.update({ where: { jobId: current }, data: { serverId: prefix } });
      await prisma.server.delete({ where: { id: serverId } });
    }
  });

  it("removes both kinds of target from every bucket as soon as the server grant is revoked", async () => {
    const grant = { userId: prefix, serverId: prefix };
    expect((await listOperationTaskResult({}, reader)).counts.all).toBe(3);
    await prisma.userServerAccess.create({ data: { ...grant, canRead: false } });
    try {
      expect(await vpsResults(reader)).toEqual({
        listed: {}, completed: [], failed: [], cancelled: [],
        counts: { all: 0, running: 0, awaitingApproval: 0, failed: 0, rejected: 0 },
      });
    } finally {
      await prisma.userServerAccess.delete({ where: { userId_serverId: grant } });
    }
  });

  describe("status buckets across downloads, platform backups and VPS backups", () => {
    const publicDownload = `${prefix}-public`;
    const privateDownload = `${prefix}-private`;
    const voided = `${prefix}-voided`;
    const queued = `${prefix}-queued`;
    const paused = `${prefix}-paused`;
    const unfinished = `${prefix}-unfinished`;
    const pruning = `${prefix}-pruning`;
    const statuses: OperationTaskStatus[] = ["pending", "running", "completed", "failed", "rejected", "cancelled", "paused"];

    beforeAll(async () => {
      await prisma.storageNode.create({ data: {
        id: prefix, name: prefix, teamId: prefix, serverId: prefix, basePath: "/drive", driver: "SFTP",
        accessGrants: { create: { userId: prefix, pathPrefix: "public", canRead: true } },
      } });
      const job = { ...owner, title: prefix, payload: {} };
      for (const [id, path, status, outcome] of [
        [publicDownload, "public", "FAILED", "RUNNING"],
        [privateDownload, "private", "COMPLETED", "FAILED"],
      ] as const) {
        await prisma.job.create({ data: {
          ...job, id, status, type: "download.execute", targetServerId: prefix,
          downloadTask: { create: {
            ...owner, serverId: prefix, directStorageNodeId: prefix, status: outcome,
            url: "https://tasks.invalid/file", targetPath: `/drive/${path}`, progress: path,
          } },
        } });
      }
      for (const [id, status, outcome] of [
        [voided, "FAILED", "VOIDED"], [queued, "RUNNING", "QUEUED"], [paused, "PENDING", "PAUSED"],
      ] as const) {
        await prisma.job.create({ data: {
          ...job, id, status, type: "backup.create",
          backupRecord: { create: { ...owner, type: "DATABASE", filePath: id, status: outcome } },
        } });
      }
      for (const [id, status, outcome] of [
        [unfinished, "RUNNING", "COMPLETED"], [pruning, "FAILED", "PRUNING"],
      ] as const) {
        await prisma.job.create({ data: {
          ...job, id, status, type: "vps-backup.create", targetServerId: prefix,
          vpsBackupRecord: { create: { serverId: prefix, backupType: "full", status: outcome } },
        } });
      }
    });

    afterAll(async () => {
      await prisma.downloadTask.deleteMany({ where: owner });
      await prisma.backupRecord.deleteMany({ where: owner });
      await prisma.vpsBackupRecord.deleteMany({ where: { jobId: { in: [unfinished, pruning] } } });
      await prisma.job.deleteMany({ where: { ...owner, id: { notIn: [current, legacy, cancelled] } } });
      await prisma.storageNode.deleteMany({ where: { id: prefix } });
    });

    const admin: TeamSession = { userId: prefix, currentTeamId: prefix, roles: ["admin"] };
    const member: TeamSession = { ...reader, permissions: ["task:read", "storage:read", "server:read"] };
    const jobsOnly: TeamSession = { ...reader, permissions: ["task:read"] };

    it.each([
      {
        name: "all readable details", session: admin, vps: "completed", privateProgress: "private",
        downloads: ["running", "failed"], backups: ["cancelled", "pending", "paused"],
      },
      {
        name: "a restricted path and no platform backups", session: member, vps: "completed", privateProgress: null,
        downloads: ["running", "completed"], backups: ["failed", "running", "pending"],
      },
      {
        name: "only the executor", session: jobsOnly, vps: "failed", privateProgress: null,
        downloads: ["failed", "completed"], backups: ["failed", "running", "pending"],
      },
    ])("matches projected IDs and global counts with $name", async ({ session, vps, downloads, backups, privateProgress }) => {
      // Nine reads of the task centre, each over every source. They are independent, so they run together; on the
      // coverage run, beside another file on a two-core runner, they still take seconds, hence the case's budget.
      const [all, dashboard, ...filteredByStatus] = await Promise.all([
        listOperationTaskResult({}, session),
        failedTaskSummary(session, new Date(Date.now() + 1_000)),
        ...statuses.map(status => listOperationTaskResult({ status }, session)),
      ]);
      expect(Object.fromEntries(all.tasks.map(task => [task.id, task.status]))).toEqual({
        [`job:${current}`]: vps, [`job:${legacy}`]: vps, [`job:${cancelled}`]: "cancelled",
        [`job:${unfinished}`]: "running", [`job:${pruning}`]: "failed",
        [`job:${publicDownload}`]: downloads[0], [`job:${privateDownload}`]: downloads[1],
        [`job:${voided}`]: backups[0], [`job:${queued}`]: backups[1], [`job:${paused}`]: backups[2],
      });
      const projectedIds = (status: OperationTaskStatus) =>
        all.tasks.filter(task => task.status === status).map(task => task.id).sort();
      const counts = {
        all: all.tasks.length,
        running: projectedIds("running").length,
        failed: projectedIds("failed").length,
        awaitingApproval: all.tasks.filter(task => task.rawStatus === "PENDING_APPROVAL").length,
        rejected: projectedIds("rejected").length,
      };
      expect(all.counts).toEqual(counts);
      // The dashboard's failure check reads the same outcomes: what it counts is what the failed filter lists.
      expect(dashboard.count).toBe(counts.failed);
      expect(projectedIds("failed")).toContain(`${dashboard.latest?.source}:${dashboard.latest?.id}`);
      expect(all.tasks.find(task => task.sourceId === privateDownload)?.progress).toBe(privateProgress);
      statuses.forEach((status, index) => {
        const filtered = filteredByStatus[index]!;
        expect(filtered.tasks.map(task => task.id).sort(), status).toEqual(projectedIds(status));
        expect(filtered.counts, status).toEqual(counts);
      });
    }, 60_000);
  });
});
