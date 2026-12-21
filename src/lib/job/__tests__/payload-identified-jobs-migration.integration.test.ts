// @vitest-environment node
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { voidBackupRecord } from "@/lib/backup/service-crud";
import { closeAdvisoryLockPoolForTests } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { cancelDownloadTask } from "@/lib/downloads/cancel";
import { requireJobForEvents } from "../event-access";
import { QUICK_SERVICE_JOB_TYPE } from "../quick-service-target";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";

const MIGRATION = "20261221010100_job_targets_and_detail_links";

/**
 * Releases before the target and link columns named a job's server and a detail's executor only in the job payload.
 * The migration moves both into their columns, which are all the hub reads now.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("jobs and details described only by job payloads", () => {
  const id = "w3compat-" + randomUUID();
  const admin: SessionPayload = { userId: id, username: id, roles: ["admin"], currentTeamId: id, mustChangePassword: false };
  const reader: SessionPayload = { ...admin, roles: [], permissions: ["task:read", "storage:read", "backup:read", "server:read"] };
  const owner = { teamId: id, createdBy: id };
  const job = (type: string, payload: Prisma.InputJsonObject, extra: { status?: "PENDING" | "COMPLETED" | "FAILED"; createdAt?: Date } = {}) =>
    prisma.job.create({ data: { ...owner, type, title: id, payload, ...extra } });
  // The statements run over this suite's rows only: other suites share the database.
  const migrate = () => applyMigrationSql(MIGRATION, Object.fromEntries([
    ...["jobs", "download_tasks", "backup_records", "vps_backup_records"].map(table => [table, `"createdBy" = '${id}'`]),
    ["servers", `"id" = '${id}'`],
  ]));

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.user.create({ data: { id, username: id, passwordHash: "fixture" } });
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await prisma.server.create({ data: { id, teamId: id, name: id, host: "payload-jobs.invalid", username: "fixture" } });
    await prisma.storageNode.create({ data: { id, name: id, teamId: id, serverId: id, basePath: "/drive", driver: "SFTP" } });
  });
  afterAll(async () => {
    await prisma.job.deleteMany({ where: { createdBy: id } });
    await prisma.userServerAccess.deleteMany({ where: { userId: id } });
    await prisma.vpsBackupRecord.deleteMany({ where: { createdBy: id } });
    await prisma.backupRecord.deleteMany({ where: { createdBy: id } });
    await prisma.downloadTask.deleteMany({ where: { createdBy: id } });
    await prisma.auditLog.deleteMany({ where: { actorId: id } });
    await prisma.storageNode.deleteMany({ where: { id } });
    await prisma.server.deleteMany({ where: { id } });
    await prisma.team.deleteMany({ where: { id } });
    await prisma.user.deleteMany({ where: { id } });
    await closeAdvisoryLockPoolForTests();
    await prisma.$disconnect();
  });

  it("links each detail to its executor, so a cancel or void reaches the job it ran under", async () => {
    const download = { ...owner, serverId: id, directStorageNodeId: id, url: "https://fixture.invalid/item", targetPath: "/drive" };
    const pending = await prisma.downloadTask.create({ data: { ...download, createdAt: new Date(1_000) } });
    const failed = await job("download.execute", { taskId: pending.id }, { status: "FAILED", createdAt: new Date(2_000) });
    const retry = await job("download.execute", { taskId: pending.id }, { createdAt: new Date(3_000) });
    // The active attempt wins over a newer finished one: it is what a cancellation has to reach.
    await job("download.execute", { taskId: pending.id }, { status: "COMPLETED", createdAt: new Date(4_000) });
    const finished = await prisma.downloadTask.create({ data: { ...download, status: "COMPLETED", createdAt: new Date(1_000) } });
    await job("download.execute", { taskId: finished.id }, { status: "COMPLETED", createdAt: new Date(2_000) });
    const last = await job("download.execute", { taskId: finished.id }, { status: "COMPLETED", createdAt: new Date(3_000) });
    const record = await prisma.backupRecord.create({ data: { ...owner, type: "DATABASE", filePath: "backups/w3compat.sql.gz" } });
    const create = await job("backup.create", { backupId: record.id, teamId: id });
    const unknown = await prisma.backupRecord.create({ data: { ...owner, type: "FUTURE", filePath: "backups/w3compat.future" } });
    const vps = await prisma.vpsBackupRecord.create({ data: { serverId: id, createdBy: id, backupType: "files" } });
    const vpsJob = await job("vps-backup.create", { recordId: vps.id, serverId: id, teamId: id });

    await migrate();

    expect(await prisma.downloadTask.findUnique({ where: { id: pending.id } })).toMatchObject({ jobId: retry.id });
    expect(await prisma.downloadTask.findUnique({ where: { id: finished.id } })).toMatchObject({ jobId: last.id });
    expect(await prisma.backupRecord.findUnique({ where: { id: record.id } })).toMatchObject({ jobId: create.id, typeV2: "DATABASE" });
    expect(await prisma.backupRecord.findUnique({ where: { id: unknown.id } })).toMatchObject({ jobId: null, typeV2: null, type: "FUTURE" });
    expect(await prisma.vpsBackupRecord.findUnique({ where: { id: vps.id } })).toMatchObject({ jobId: vpsJob.id });
    await migrate();
    expect(await prisma.downloadTask.findUnique({ where: { id: finished.id } })).toMatchObject({ jobId: last.id });

    expect(await cancelDownloadTask(admin, pending.id, false, "en")).toEqual({ success: true });
    expect(await prisma.job.findUnique({ where: { id: retry.id } })).toMatchObject({ status: "CANCELLED" });
    expect(await prisma.job.findUnique({ where: { id: failed.id } })).toMatchObject({ status: "FAILED" });
    await voidBackupRecord({ id: record.id, reason: "withdrawn" });
    expect(await prisma.job.findUnique({ where: { id: create.id } })).toMatchObject({ status: "CANCELLED" });
  });

  it("files each job under the server its payload named and checks that server's grants", async () => {
    const task = await prisma.downloadTask.create({ data: { ...owner, serverId: id, url: "https://fixture.invalid/other", targetPath: "/drive" } });
    const attempt = await job("download.execute", { taskId: task.id });
    const named = await job("vps_backup.create", { serverId: id });
    const quick = await job(QUICK_SERVICE_JOB_TYPE, { slug: id, serverId: ` ${id} `, instanceKey: "other" });
    const byInstance = await job(QUICK_SERVICE_JOB_TYPE, { slug: id, instanceKey: id });
    const hub = await job(QUICK_SERVICE_JOB_TYPE, { slug: id, instanceKey: "hub-host" });
    const unresolved = await job(QUICK_SERVICE_JOB_TYPE, { slug: id, serverId: null, instanceKey: id });
    const deleted = await job("playbook.run", { serverId: `${id}-deleted` });

    await migrate();

    const targets = await prisma.job.findMany({
      where: { id: { in: [attempt, named, quick, byInstance, hub, unresolved, deleted].map(row => row.id) } }, select: { id: true, targetServerId: true },
    });
    expect(Object.fromEntries(targets.map(row => [row.id, row.targetServerId]))).toEqual({
      [attempt.id]: id, [named.id]: id, [quick.id]: id, [byInstance.id]: id, [hub.id]: null, [unresolved.id]: null, [deleted.id]: null,
    });
    const visible = async (jobs: Array<{ id: string }>) => {
      const seen = [];
      for (const { id: jobId } of jobs) {
        if (await requireJobForEvents(jobId, reader).then(() => true, () => false)) seen.push(jobId);
      }
      return seen;
    };
    const all = [attempt, named, quick, byInstance, hub, unresolved, deleted];
    expect(await visible(all)).toEqual([attempt.id, named.id, quick.id, byInstance.id, hub.id]);
    await prisma.userServerAccess.create({ data: { userId: id, serverId: id, canRead: false } });
    expect(await visible(all)).toEqual([hub.id]);
  });
});
