// @vitest-environment node
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { SessionPayload } from "@/lib/auth/session";
import { unpauseDownload } from "@/lib/aria2/service";
import { backupExecutor } from "@/lib/backup/job-link";
import { enqueueBackupCreation, enqueueBackupRetry } from "@/lib/backup/manual-jobs";
import { createBackupRecord, voidBackupRecord } from "@/lib/backup/service-crud";
import { runExistingBackupRecord } from "@/lib/backup/service-runtime";
import { backupKind } from "@/lib/backup/service-types";
import { failedTaskSummary } from "@/lib/dashboard/attention-queries";
import { prisma } from "@/lib/db";
import { parseDatabaseSchema } from "@/lib/db/pg-adapter";
import { cancelDownloadTask } from "@/lib/downloads/cancel";
import { controlDownloadTask } from "@/lib/downloads/control";
import { enqueueDownloadExecutionJob } from "@/lib/downloads/execution-worker";
import { cancelDownloadAttempt, downloadExecutor, findRunnableDownloadJob } from "@/lib/downloads/job-link";
import { listDownloadTasks } from "@/lib/downloads/service";
import { listOperationTaskResult } from "@/lib/operation-task/service";
import { execRemoteCommand } from "@/lib/ssh/client";
import { adoptOrVerifyDetailExecutor } from "../detail-query";
import { requireJobForEvents } from "../event-access";
import { cancelJobInTx, enqueueJob } from "../service";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

vi.mock("@/lib/aria2/service", async original => ({
  ...await original<typeof import("@/lib/aria2/service")>(),
  unpauseDownload: vi.fn(async () => undefined),
}));
vi.mock("@/lib/ssh/client", async original => ({
  ...await original<typeof import("@/lib/ssh/client")>(),
  buildSshParamsFromServer: vi.fn(async () => ({})),
  execRemoteCommand: vi.fn(),
}));

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("current job and detail ownership (PostgreSQL)", () => {
  const id = "detail_" + randomUUID().replaceAll("-", "");
  const session: SessionPayload = { userId: id, username: id, roles: ["admin"], currentTeamId: id, mustChangePassword: false };
  const owner = { teamId: id, createdBy: id };
  const download = { ...owner, serverId: id, directStorageNodeId: id, url: "https://fixture.invalid/item", targetPath: "/drive" };
  const backup = { ...owner, type: "DATABASE", filePath: "backups/fixture.sql.gz" };
  const sql = new Client({ connectionString: process.env.DATABASE_URL });
  let connected = false;

  beforeAll(async () => {
    const url = assertDisposableTestDatabase();
    await sql.connect();
    connected = true;
    await sql.query("SELECT set_config('search_path', format('pg_catalog, %I, pg_temp', $1::text), false)", [parseDatabaseSchema(url.href)]);
    await prisma.user.create({ data: { id, username: id, passwordHash: "fixture" } });
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await prisma.server.create({ data: { id, teamId: id, name: id, host: "fixture.invalid", username: "fixture" } });
    await prisma.storageNode.create({ data: { id, name: id, teamId: id, serverId: id, basePath: "/drive", driver: "SFTP" } });
  });

  afterEach(async () => {
    if (!connected) return;
    await prisma.job.deleteMany({ where: { OR: [{ teamId: id }, { createdBy: id }] } });
    await prisma.backupRecord.deleteMany({ where: { createdBy: id } });
    await prisma.downloadTask.deleteMany({ where: { serverId: id } });
  });
  afterAll(async () => {
    if (!connected) return;
    await sql.end();
    await prisma.auditLog.deleteMany({ where: { actorId: id } });
    await prisma.storageNode.deleteMany({ where: { id } });
    await prisma.server.deleteMany({ where: { id } });
    await prisma.team.deleteMany({ where: { id } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.$disconnect();
  });

  it("rolls the detail, executor and enqueued event back as a unit", async () => {
    let jobId = "";
    await expect(prisma.$transaction(async tx => {
      const task = await tx.downloadTask.create({ data: download });
      const job = await enqueueDownloadExecutionJob({ taskId: task.id, mode: "direct", teamId: id, userId: id }, tx);
      jobId = job.id;
      expect(await tx.downloadTask.findUnique({ where: { jobId } })).toMatchObject({ id: task.id });
      expect(await tx.jobEvent.count({ where: { jobId, type: "enqueued" } })).toBe(1);
      throw new Error("abort after enqueue");
    })).rejects.toThrow("abort after enqueue");
    expect(await prisma.job.count({ where: { id: jobId } })).toBe(0);
    expect(await prisma.jobEvent.count({ where: { jobId } })).toBe(0);
    expect(await prisma.downloadTask.count({ where: { serverId: id } })).toBe(0);
  });

  it("rejects the cancellation instead of returning a count and afterCommit on a PostgreSQL abort", async () => {
    const task = await prisma.downloadTask.create({ data: download });
    const job = await enqueueDownloadExecutionJob({ taskId: task.id, mode: "direct", teamId: id, userId: id });
    // Force a real FK violation on the final statement, scoped to this transaction.
    const brokenJournal = prisma.$extends({ query: { jobEvent: {
      create({ args, query }) {
        if (args.data.type === "cancelled") args.data.jobId = randomUUID();
        return query(args);
      },
    } } });
    await expect(brokenJournal.$transaction(async tx => {
      await tx.downloadTask.update({ where: { id: task.id }, data: { status: "CANCELLED" } });
      return cancelJobInTx(tx as unknown as Prisma.TransactionClient, job.id, session);
    })).rejects.toMatchObject({ code: "P2003" });
    expect(await prisma.job.findUnique({ where: { id: job.id } })).toMatchObject({ status: "PENDING", cancelledAt: null });
    expect(await prisma.downloadTask.findUnique({ where: { id: task.id } })).toMatchObject({ status: "PENDING" });
    expect(await prisma.jobEvent.count({ where: { jobId: job.id, type: "cancelled" } })).toBe(0);
  });

  it.each(["download_tasks", "backup_records"] as const)("enforces nullable uniqueness and SET NULL on %s", async table => {
    const isDownload = table === "download_tasks";
    const make = () => isDownload ? prisma.downloadTask.create({ data: download }) : prisma.backupRecord.create({ data: backup });
    const first = await make();
    const second = await make();
    expect([first.jobId, second.jobId]).toEqual([null, null]);
    const job = await prisma.job.create({ data: { ...owner, type: isDownload ? "download.execute" : "backup.create",
      title: id, status: "COMPLETED", payload: { [isDownload ? "taskId" : "backupId"]: first.id } } });
    const link = (detailId: string, jobId: string) => sql.query(`UPDATE ${table} SET "jobId" = $1 WHERE id = $2`, [jobId, detailId]);
    await link(first.id, job.id);
    await expect(link(second.id, job.id)).rejects.toMatchObject({ code: "23505" });
    await expect(link(second.id, randomUUID())).rejects.toMatchObject({ code: "23503" });
    await prisma.job.delete({ where: { id: job.id } });
    const row = isDownload ? await prisma.downloadTask.findUniqueOrThrow({ where: { id: first.id } })
      : await prisma.backupRecord.findUniqueOrThrow({ where: { id: first.id } });
    expect(row).toEqual(first);
  });

  it("rolls a backup and its journal back when the transaction aborts after enqueueJob", async () => {
    let jobId = "";
    await expect(prisma.$transaction(async tx => {
      const record = await createBackupRecord({ ...owner, type: "DATABASE" }, tx);
      const job = await enqueueJob({ ...owner, type: "backup.create", title: id, payload: { backupId: record.id } }, tx);
      jobId = job.id;
      expect(await tx.jobEvent.count({ where: { jobId } })).toBe(1);
      throw new Error("abort backup");
    })).rejects.toThrow("abort backup");
    expect(await prisma.backupRecord.count({ where: owner })).toBe(0);
    expect(await prisma.job.count({ where: { id: jobId } })).toBe(0);
    expect(await prisma.jobEvent.count({ where: { jobId } })).toBe(0);
  });

  it("keeps the synchronous create unlinked, replaces a failed attempt and voids only its current create", async () => {
    const synchronous = await createBackupRecord({ type: "FILES", createdBy: id });
    expect(synchronous).toMatchObject({ type: "FILES", typeV2: "FILES", jobId: null });
    expect(backupKind("FUTURE")).toBeNull();
    const first = await enqueueBackupCreation({ type: "FULL" }, id);
    expect(first.backup).not.toHaveProperty("jobId");
    expect(first.backup).not.toHaveProperty("typeV2");
    const where = { id: first.backup.id };
    expect(await prisma.backupRecord.findUnique({ where })).toMatchObject({ typeV2: "FULL", jobId: first.jobId });
    await prisma.job.update({ where: { id: first.jobId }, data: { status: "FAILED" } });
    await prisma.backupRecord.update({ where, data: { status: "FAILED" } });
    const retry = await enqueueBackupRetry(where.id, session);
    expect(retry.jobId).not.toBe(first.jobId);
    expect(await enqueueBackupRetry(where.id, session)).toMatchObject({ jobId: retry.jobId, deduped: true });
    const result = await voidBackupRecord({ ...where, reason: "superseded", session });
    expect(result.status).toBe("VOIDED");
    expect(result).not.toHaveProperty("jobId");
    expect(await prisma.backupRecord.findUnique({ where })).toMatchObject({ jobId: retry.jobId, status: "VOIDED" });
    expect(await prisma.job.findUnique({ where: { id: first.jobId }, include: { events: true } }))
      .toMatchObject({ status: "FAILED", events: [{ type: "enqueued" }] });
    expect(await prisma.job.findUnique({ where: { id: retry.jobId } })).toMatchObject({ status: "CANCELLED" });
    expect(await prisma.jobEvent.count({ where: { jobId: retry.jobId, type: "cancelled" } })).toBe(1);
    await expect(enqueueBackupRetry(where.id, session)).rejects.toThrow();
  });

  it("resumes onto a new executor once and keeps the original event history", async () => {
    const task = await prisma.downloadTask.create({ data: { ...download, relayMode: true, aria2Gid: "0000000000000001",
      transferManifest: { pausedUntil: Date.now() + 60_000 } } });
    const old = await enqueueDownloadExecutionJob({ taskId: task.id, mode: "aria2_relay", userId: id, teamId: id });
    await prisma.job.update({ where: { id: old.id }, data: { status: "COMPLETED" } });
    const resume = () => controlDownloadTask(session, { action: "resume", taskId: task.id }, "en");
    expect(await resume()).toEqual({ success: true });
    const resumed = await prisma.downloadTask.findUniqueOrThrow({ where: { id: task.id } });
    expect(resumed.status).toBe("RUNNING");
    expect(resumed.jobId).toBeTruthy();
    expect(resumed.jobId).not.toBe(old.id);
    expect(await resume()).toEqual({ success: true });
    expect(await prisma.job.count({ where: { ...owner, targetServerId: id } })).toBe(2);
    expect(await prisma.jobEvent.count({ where: { jobId: old.id } })).toBe(1);
    expect(await findRunnableDownloadJob(prisma, resumed)).toEqual({ id: resumed.jobId });
  });

  it("restricts a download journal by its server even for a pre-migration executor", async () => {
    const reader: SessionPayload = { ...session, roles: [], permissions: ["task:read", "storage:read"] };
    const task = await prisma.downloadTask.create({ data: download });
    const job = await enqueueDownloadExecutionJob({ taskId: task.id, teamId: id, userId: id, mode: "direct" });
    expect(job.targetServerId).toBe(id);
    await prisma.job.update({ where: { id: job.id }, data: { targetServerId: null, payload: { taskId: task.id } } });
    await expect(requireJobForEvents(job.id, reader)).resolves.toMatchObject({ id: job.id });
    const grant = { userId: id, serverId: id };
    await prisma.userServerAccess.create({ data: { ...grant, canRead: false } });
    try {
      await expect(requireJobForEvents(job.id, reader)).rejects.toMatchObject({ status: 404 });
      const page = await listOperationTaskResult({ limit: 3 }, reader);
      expect(page.tasks).toEqual([]);
      expect(page.counts.all).toBe(0);
    } finally {
      await prisma.userServerAccess.delete({ where: { userId_serverId: grant } });
    }
  });

  it.each([backupExecutor, downloadExecutor])("adopts only the sole newer mixed-version retry of $type", async executor => {
    const isBackup = executor === backupExecutor;
    const teamId = isBackup ? null : id;
    const createdAt = new Date(1_000);
    const detail = isBackup
      ? await prisma.backupRecord.create({ data: { ...backup, teamId, createdAt } })
      : await prisma.downloadTask.create({ data: { ...download, createdAt, status: "RUNNING" } });
    const where = { id: detail.id };
    const data = { teamId, createdBy: id, type: executor.type, title: id, payload: { [executor.payloadKey]: detail.id } };
    const original = await prisma.job.create({ data: { ...data, createdAt: new Date(2_000) } });
    const link = { jobId: original.id };
    const linked = isBackup ? await prisma.backupRecord.update({ where, data: link })
      : await prisma.downloadTask.update({ where, data: link });
    const retry = await prisma.job.create({ data: { ...data, createdAt: new Date(3_000), status: "RUNNING",
      attempts: 1, workerId: "new-worker", leaseExpiresAt: new Date(Date.now() + 60_000) } });
    const adopt = () => adoptOrVerifyDetailExecutor(retry, linked, executor);
    expect(await adopt()).toBe(false); // The linked attempt still owns the work.
    await prisma.job.update({ where: { id: original.id }, data: { status: "FAILED", createdAt: new Date(4_000) } });
    expect(await adopt()).toBe(false);
    await prisma.job.update({ where: { id: original.id }, data: { createdAt: new Date(2_000) } });
    const concurrent = await prisma.job.create({ data });
    expect(await adopt()).toBe(false);
    await prisma.job.update({ where: { id: concurrent.id }, data: { status: "CANCELLED" } });
    await prisma.job.createMany({ data: [
      { ...data, teamId: isBackup ? id : null }, { ...data, type: "unrelated" },
      { ...data, payload: { [executor.payloadKey]: "other" } }, { ...data, createdAt: new Date(0) },
    ] });
    expect(await adopt()).toBe(true);
    const current = isBackup ? await prisma.backupRecord.findUnique({ where }) : await prisma.downloadTask.findUnique({ where });
    expect(current).toEqual({ ...linked, jobId: retry.id });
  });

  it.each(["PENDING", "COMPLETED"] as const)("resumes across a backfill of the same %s relay executor", async status => {
    const task = await prisma.downloadTask.create({ data: { ...download, relayMode: true, aria2Gid: "0000000000000002",
      transferManifest: { pausedUntil: Date.now() + 60_000 } } });
    const job = await prisma.job.create({ data: { ...owner, type: "download.execute", title: id, status, payload: { taskId: task.id } } });
    vi.mocked(unpauseDownload).mockImplementationOnce(async gid => {
      await sql.query('UPDATE download_tasks SET "jobId" = $1 WHERE id = $2', [job.id, task.id]);
      return gid;
    });
    expect(await controlDownloadTask(session, { action: "resume", taskId: task.id }, "en")).toEqual({ success: true });
    const resumed = await prisma.downloadTask.findUniqueOrThrow({ where: { id: task.id } });
    expect(resumed.status).toBe("RUNNING");
    expect(await findRunnableDownloadJob(prisma, resumed)).toEqual({ id: resumed.jobId });
    expect(resumed.jobId === job.id).toBe(status === "PENDING");
  });

  it.each(["replacement", "receipt"])("rejects a changed relay %s even when the original link was empty", async change => {
    const task = await prisma.downloadTask.create({ data: { ...download, relayMode: true, aria2Gid: "0000000000000003",
      transferManifest: { pausedUntil: Date.now() + 60_000 } } });
    const data = { ...owner, type: "download.execute", title: id, payload: { taskId: task.id } };
    const job = await prisma.job.create({ data });
    vi.mocked(unpauseDownload).mockImplementationOnce(async gid => {
      const next = change === "replacement" ? await prisma.job.create({ data }) : job;
      await prisma.downloadTask.update({ where: { id: task.id }, data: { jobId: next.id,
        ...(change === "receipt" && { transferManifest: { pausedUntil: Date.now() + 120_000 } }) } });
      return gid;
    });
    await expect(controlDownloadTask(session, { action: "resume", taskId: task.id }, "en")).rejects.toMatchObject({ code: "CONFLICT", status: 409 });
    expect(await prisma.downloadTask.findUnique({ where: { id: task.id } })).toMatchObject({ status: "PENDING" });
  });

  it.each(["PENDING", "COMPLETED", "replacement"] as const)("fences the direct stop against a %s link change", async scenario => {
    const task = await prisma.downloadTask.create({ data: { ...download, status: "RUNNING", pid: 123 } });
    const data = { ...owner, type: "download.execute", title: id, payload: { taskId: task.id } };
    const job = await prisma.job.create({ data: { ...data, status: scenario === "PENDING" ? "PENDING" : "COMPLETED" } });
    vi.mocked(execRemoteCommand).mockImplementationOnce(async () => {
      const next = scenario === "replacement" ? await prisma.job.create({ data }) : job;
      await sql.query('UPDATE download_tasks SET "jobId" = $1 WHERE id = $2', [next.id, task.id]);
      return { stdout: "STOPPED", stderr: "", exitCode: 0 };
    });
    const replaced = scenario === "replacement";
    const cancel = cancelDownloadTask(session, task.id, false, "en");
    if (replaced) await expect(cancel).rejects.toMatchObject({ code: "CONFLICT", status: 409 });
    else expect(await cancel).toEqual({ success: true });
    const row = await prisma.downloadTask.findUniqueOrThrow({ where: { id: task.id } });
    expect(row.status).toBe(replaced ? "RUNNING" : "CANCELLED");
    const linked = await prisma.job.findUniqueOrThrow({ where: { id: row.jobId! } });
    expect(linked.status).toBe(replaced ? "PENDING" : scenario === "PENDING" ? "CANCELLED" : "COMPLETED");
  });

  it("resolves a legacy payload only within the same customer and coordinates cancellation after a winning CAS", async () => {
    const task = await prisma.downloadTask.create({ data: download });
    const input = { type: "download.execute", title: id, createdBy: id, payload: { taskId: task.id } };
    const other = await prisma.job.create({ data: input });
    expect(await findRunnableDownloadJob(prisma, task)).toBeNull();
    const job = await prisma.job.create({ data: { ...input, teamId: id, status: "RUNNING", workerId: "owner",
      workerHeartbeatAt: new Date(), leaseExpiresAt: new Date(Date.now() + 60_000) } });
    expect(await findRunnableDownloadJob(prisma, task)).toEqual({ id: job.id });
    expect(await cancelDownloadAttempt(task, session, "lost", { status: "RUNNING" })).toBeNull();
    expect(await prisma.jobEvent.count({ where: { jobId: job.id } })).toBe(0);
    expect(await cancelDownloadTask(session, task.id, false, "en")).toEqual({ success: true });
    const cancelled = await prisma.job.findUniqueOrThrow({ where: { id: job.id } });
    expect(cancelled).toMatchObject({ status: "CANCELLED", completedAt: expect.any(Date), cancelledAt: cancelled.completedAt,
      workerId: null, leaseExpiresAt: null, workerHeartbeatAt: null });
    expect(await prisma.job.findUnique({ where: { id: other.id } })).toMatchObject({ status: "PENDING" });
    expect(await prisma.downloadTask.findUnique({ where: { id: task.id } })).toMatchObject({ status: "CANCELLED" });
  });

  it("voids a legacy backup through the internal service with the record's exact customer scope", async () => {
    const record = await prisma.backupRecord.create({ data: backup });
    const data = { type: "backup.create", title: id, createdBy: id, payload: { backupId: record.id } };
    const job = await prisma.job.create({ data: { ...data, teamId: id } });
    const other = await prisma.job.create({ data });
    await voidBackupRecord({ id: record.id, reason: "withdrawn" });
    expect(await prisma.job.findUnique({ where: { id: job.id } })).toMatchObject({ status: "CANCELLED" });
    expect(await prisma.job.findUnique({ where: { id: other.id } })).toMatchObject({ status: "PENDING" });
  });

  it("allows a backfill to attach the same executor between the worker read and its pending CAS", async () => {
    const record = await prisma.backupRecord.create({ data: backup });
    const job = await prisma.job.create({ data: { ...owner, type: "backup.create", title: id, payload: { backupId: record.id } } });
    const claim = { id: job.id, workerId: "worker", attempts: 1 };
    await sql.query('UPDATE backup_records SET "jobId" = $1 WHERE id = $2', [job.id, record.id]);
    // Replay the worker's pre-backfill snapshot. A revoked submitter must still fail the pending record.
    const read = vi.spyOn(prisma.backupRecord, "findUnique").mockResolvedValueOnce(record);
    try {
      await expect(runExistingBackupRecord({ id: record.id, claim, requestedBy: null })).rejects.toMatchObject({ status: 403 });
    } finally {
      read.mockRestore();
    }
    expect(await prisma.backupRecord.findUnique({ where: { id: record.id } })).toMatchObject({ jobId: job.id, status: "FAILED" });
  });

  it("keeps a running transfer discoverable after dispatch completes and deduplicates across attention passes", async () => {
    const task = await prisma.downloadTask.create({ data: { ...download, fileName: "report.csv", status: "RUNNING" } });
    const job = await enqueueDownloadExecutionJob({ taskId: task.id, mode: "direct", userId: id, teamId: id });
    await prisma.job.update({ where: { id: job.id }, data: { status: "COMPLETED" } });
    const running = await listOperationTaskResult({ status: "running" }, session);
    expect(running.tasks).toMatchObject([{ id: `job:${job.id}`, status: "running", eventCount: 1 }]);
    expect(running.counts).toEqual({ all: 1, failed: 0, running: 1, awaitingApproval: 0, rejected: 0 });
    expect((await listOperationTaskResult({ status: "completed" }, session)).tasks).toEqual([]);
    const file = await listOperationTaskResult({ q: "report.csv" }, session);
    expect(file.tasks.map(t => t.id)).toEqual([`download:${task.id}`]);
    const both = await listOperationTaskResult({ status: ["running", "completed"], sort: "attention" }, session);
    expect(both.tasks.map(t => t.id)).toEqual([`job:${job.id}`]);
    expect(both.counts).toEqual(running.counts);
    expect(both.tasks[0]?.status).toBe("running");
    await prisma.downloadTask.update({ where: { id: task.id }, data: { status: "FAILED" } });
    const failed = await listOperationTaskResult({ status: "failed", taskType: "download.execute" }, session);
    expect(failed.tasks).toMatchObject([{ id: `job:${job.id}`, status: "failed", eventCount: 1 }]);
    expect(failed.counts).toMatchObject({ all: 1, failed: 1, running: 0 });
    const reader = { ...session, roles: [], permissions: ["task:read" as const] };
    const privateDetail = await listOperationTaskResult({}, reader);
    expect(privateDetail.tasks).toMatchObject([{ id: `job:${job.id}`, status: "completed" }]);
    expect(privateDetail.counts).toMatchObject({ all: 1, failed: 0, running: 0 });
  });

  it("counts each failed pair once and follows a subsequent backup void in the dashboard and task centre", async () => {
    const task = await prisma.downloadTask.create({ data: { ...download, status: "FAILED", fileName: "failed.bin" } });
    const record = await prisma.backupRecord.create({ data: { ...backup, status: "FAILED" } });
    const data = { ...owner, title: id, status: "FAILED" as const };
    const run = await prisma.job.create({ data: { ...data, type: "download.execute", payload: { taskId: task.id } } });
    const create = await prisma.job.create({ data: { ...data, type: "backup.create", payload: { backupId: record.id } } });
    await prisma.downloadTask.update({ where: { id: task.id }, data: { jobId: run.id } });
    await prisma.backupRecord.update({ where: { id: record.id }, data: { jobId: create.id } });
    const dashboard = () => failedTaskSummary(session, new Date(Date.now() + 1_000));
    expect((await dashboard()).count).toBe(2);
    expect((await listOperationTaskResult({}, session)).counts).toMatchObject({ all: 2, failed: 2 });
    await voidBackupRecord({ id: record.id, reason: "discard", session });
    expect((await dashboard()).count).toBe(1);
    const cancelled = await listOperationTaskResult({ status: "cancelled" }, session);
    expect(cancelled.tasks).toMatchObject([{ id: `job:${create.id}`, status: "cancelled" }]);
    expect(cancelled.counts).toMatchObject({ all: 2, failed: 1 });
    const failed = await listOperationTaskResult({ status: "failed", limit: 1 }, session);
    expect(failed.tasks.map(t => t.id)).toEqual([`job:${run.id}`]);
    await prisma.job.update({ where: { id: run.id }, data: { status: "COMPLETED" } });
    expect((await dashboard()).count).toBe(1);
    await prisma.job.update({ where: { id: create.id }, data: { createdBy: null } });
    const reader = { ...session, roles: [], permissions: ["task:read" as const, "backup:read" as const] };
    expect((await failedTaskSummary(reader, new Date(Date.now() + 1_000))).count).toBe(0);
  });

  it("keeps the visible failed job when the linked directory is private and the detail when the job is private", async () => {
    const task = await prisma.downloadTask.create({ data: { ...download, status: "RUNNING", targetPath: "/drive/private" } });
    const job = await enqueueDownloadExecutionJob({ taskId: task.id, teamId: id, userId: id, mode: "direct" });
    await prisma.job.update({ where: { id: job.id }, data: { status: "FAILED" } });
    const reader: SessionPayload = { ...session, roles: [], permissions: ["task:read", "storage:read"] };
    const dashboard = () => failedTaskSummary(reader, new Date(Date.now() + 1_000));
    const grant = await prisma.userStorageAccess.create({ data: { storageNodeId: id, userId: id, pathPrefix: "public", canRead: true } });
    try {
      expect(await dashboard()).toMatchObject({ count: 1, latest: { source: "job", id: job.id } });
      const denied = await listOperationTaskResult({ status: "failed" }, reader);
      expect(denied.tasks).toMatchObject([{ id: `job:${job.id}`, status: "failed" }]);
      expect(denied.counts).toMatchObject({ all: 1, failed: 1, running: 0 });
      await prisma.downloadTask.update({ where: { id: task.id }, data: { targetPath: "/drive/public" } });
      expect((await dashboard()).count).toBe(0);
      await prisma.job.update({ where: { id: job.id }, data: { createdBy: null } });
      await prisma.downloadTask.update({ where: { id: task.id }, data: { status: "FAILED" } });
      expect(await dashboard()).toMatchObject({ count: 1, latest: { source: "download", id: task.id } });
      const accessible = await listOperationTaskResult({ status: "failed" }, reader);
      expect(accessible.tasks.map(row => row.id)).toEqual([`download:${task.id}`]);
      expect(accessible.counts).toMatchObject({ all: 1, failed: 1 });
    } finally {
      await prisma.userStorageAccess.delete({ where: { id: grant.id } });
    }
  });

  it("deduplicates before paging, keeps events available and retains a detail when its job is private", async () => {
    const task = await prisma.downloadTask.create({ data: download });
    const executor = await enqueueDownloadExecutionJob({ taskId: task.id, mode: "direct", userId: id, teamId: id });
    const record = await prisma.backupRecord.create({ data: { ...backup, status: "FAILED" } });
    const retry = await enqueueBackupRetry(record.id, session);
    const lone = await prisma.backupRecord.create({ data: { ...backup, createdAt: new Date(0), status: "FAILED" } });
    const page = await listOperationTaskResult({ limit: 3 }, session);
    expect(page.counts).toEqual({ all: 3, failed: 1, running: 0, awaitingApproval: 0, rejected: 0 });
    expect(page.tasks.map(t => t.id).sort()).toEqual([`job:${executor.id}`, `job:${retry.jobId}`, `backup:${lone.id}`].sort());
    expect(page.tasks.find(t => t.sourceId === executor.id)?.eventCount).toBe(1);
    expect(await requireJobForEvents(executor.id, session)).toMatchObject({ id: executor.id });
    const filtered = await listOperationTaskResult({ taskType: "DATABASE" }, session);
    expect(filtered.tasks.map(t => t.sourceId)).toContain(record.id);
    expect(filtered.counts).toEqual(page.counts);
    const listed = await listDownloadTasks(session, {}, "en");
    expect(listed.tasks[0]).not.toHaveProperty("jobId");
    await prisma.job.update({ where: { id: executor.id }, data: { createdBy: null } });
    const member: SessionPayload = { ...session, roles: [], permissions: ["task:read", "storage:read"] };
    const own = await listOperationTaskResult({ limit: 2 }, member);
    expect(own.tasks.map(t => t.id).sort()).toEqual([`download:${task.id}`, `job:${retry.jobId}`].sort());
    expect(own.counts.all).toBe(2);
    await expect(requireJobForEvents(executor.id, member)).rejects.toMatchObject({ status: 404 });
  });

  it("backfills only unambiguous same-scope links and known kinds, even across one-row pages", async () => {
    const updatedAt = new Date("2026-01-01T08:09:10.123Z");
    const good = await prisma.downloadTask.create({ data: { ...download, updatedAt } });
    const ambiguous = await prisma.downloadTask.create({ data: { ...download, updatedAt } });
    const platform = await prisma.backupRecord.create({ data: { ...backup, updatedAt, teamId: null } });
    const foreign = await prisma.backupRecord.create({ data: { ...backup, updatedAt, type: "FILES" } });
    const unknown = await prisma.backupRecord.create({ data: { ...backup, updatedAt, type: "FUTURE" } });
    const job = (type: string, payload: Record<string, string>, teamId: string | null = id) =>
      prisma.job.create({ data: { type, payload, title: id, createdBy: id, teamId } });
    const direct = await job("download.execute", { taskId: good.id });
    await prisma.job.create({ data: { ...owner, type: "download.execute", title: id, createdAt: new Date(0), payload: { taskId: good.id } } });
    await job("download.execute", { taskId: ambiguous.id });
    await job("download.execute", { taskId: ambiguous.id });
    const creation = await job("backup.create", { backupId: platform.id }, null);
    await job("backup.create", { backupId: foreign.id }, null);
    await job("backup.drill", { backupId: unknown.id });

    // Restrict the CLI's whole-table scans to this fixture, including in parallel CI runs.
    const url = new URL(process.env.DATABASE_URL!);
    url.searchParams.set("schema", id);
    const run = (...args: string[]) => JSON.parse(execFileSync(process.execPath,
      ["scripts/backfill-job-detail-links.mjs", "--batch-size", "1", ...args],
      { encoding: "utf8", env: { ...process.env, DATABASE_URL: url.href } }));
    await sql.query(`CREATE SCHEMA ${id}`);
    try {
      await sql.query(`CREATE DOMAIN ${id}."BackupKind" AS "BackupKind"`);
      for (const table of ["jobs", "download_tasks", "backup_records"]) {
        await sql.query(`CREATE VIEW ${id}.${table} AS SELECT * FROM ${table} WHERE "createdBy" = '${id}'`);
      }
      const expected = {
        download_tasks: { linked: 1, ambiguous: 1, skipped: 0 },
        backup_records: { linked: 1, ambiguous: 0, skipped: 2, typeV2: 2 },
      };
      expect(run("--dry-run")).toMatchObject({ dryRun: true, ...expected });
      expect(await prisma.backupRecord.findUnique({ where: { id: platform.id } })).toEqual(platform);
      expect(await prisma.downloadTask.findUnique({ where: { id: good.id } })).toEqual(good);
      expect(run()).toMatchObject({ dryRun: false, ...expected });
      expect(await prisma.downloadTask.findUnique({ where: { id: good.id } })).toEqual({ ...good, jobId: direct.id });
      expect(await prisma.downloadTask.findUnique({ where: { id: ambiguous.id } })).toEqual(ambiguous);
      expect(await prisma.backupRecord.findUnique({ where: { id: platform.id } }))
        .toEqual({ ...platform, jobId: creation.id, typeV2: "DATABASE" });
      expect(await prisma.backupRecord.findUnique({ where: { id: foreign.id } })).toEqual({ ...foreign, typeV2: "FILES" });
      expect(await prisma.backupRecord.findUnique({ where: { id: unknown.id } })).toEqual(unknown);
      expect(run()).toMatchObject({ download_tasks: { linked: 0, ambiguous: 1 }, backup_records: { linked: 0, typeV2: 0 } });
    } finally {
      await sql.query(`DROP SCHEMA ${id} CASCADE`);
    }
  }, 30_000);
});
