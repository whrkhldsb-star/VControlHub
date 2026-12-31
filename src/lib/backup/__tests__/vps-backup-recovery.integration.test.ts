// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { staleJobHandlers } from "@/lib/composition/job-recovery";
import { recoverStaleRunningJobs } from "@/lib/job/service";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { retryVpsBackup, triggerVpsBackup } from "../vps-backup-actions";
import { listVpsBackupSchedules } from "../vps-backup-schedule-service";
import { listVpsBackupRecords, retryPendingVpsOffsiteUploads, runVpsBackupRecord } from "../vps-backup-service";

const payload = Buffer.alloc(128, 7);
const remote = vi.hoisted(() => ({ put: vi.fn(), exec: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })) }));
vi.mock("@/lib/ssh/client", () => ({
  buildSshParamsFromServer: async () => ({ host: "fixture.invalid", port: 22, username: "fixture" }),
  execRemoteCommand: remote.exec,
}));
vi.mock("@/lib/ssh/sftp-service", () => ({
  downloadFile: async () => ({ stream: Readable.from([payload]), size: payload.length }),
}));
vi.mock("@/lib/i18n/server-locale-cookie", () => ({ getServerLocale: async () => "en" }));
vi.mock("@/lib/settings/offsite", () => ({
  loadOffsiteConfig: async () => ({
    enabled: true, endpoint: "https://s3.example.test", bucket: "archives", region: "us-east-1", pathPrefix: "test/",
  }),
}));
vi.mock("@/lib/offsite/schema", () => ({ validateOffsiteConfigForUse: () => [] }));
vi.mock("@/lib/offsite/s3-client", async original => ({
  ...await original<typeof import("@/lib/offsite/s3-client")>(),
  S3Client: class { putFile = remote.put; },
}));

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("VPS archive ownership and settlement", () => {
  const id = `vps-recovery-${randomUUID()}`;
  const other = id + "-other";
  const session = { userId: id, username: id, currentTeamId: id, roles: [], mustChangePassword: false };
  let root: string;

  beforeAll(async () => {
    assertDisposableTestDatabase();
    root = await mkdtemp(join(tmpdir(), "vch-archive-"));
    vi.stubEnv("VCH_STORAGE_ROOT", root);
    await prisma.team.createMany({ data: [id, other].map(teamId => ({ id: teamId, name: teamId, slug: teamId })) });
    await prisma.user.create({ data: { id, username: id, passwordHash: "unused", status: "ACTIVE", mustChangePassword: false } });
    await prisma.identityTemplate.create({ data: { id, name: id, permissions: ["server:read", "server:write"] } });
    await prisma.teamMember.create({ data: { userId: id, teamId: id, identityTemplateId: id } });
    await prisma.server.create({ data: { id, teamId: id, name: id, host: "fixture.invalid", username: "fixture", tags: [] } });
  });
  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("shares one queued or running retry and admits another after a failed attempt", async () => {
    const serverId = id + "-retry";
    await prisma.server.create({ data: { id: serverId, teamId: id, name: serverId, host: "fixture.invalid", username: "fixture" } });
    const failed = await prisma.vpsBackupRecord.create({ data: { serverId, backupType: "custom", paths: ["/etc"], status: "FAILED" } });
    const retry = () => retryVpsBackup(serverId, failed.id, session);
    const results = await Promise.all([retry(), retry(), retry()]);
    expect(new Set(results.map(r => r.recordId)).size).toBe(1);
    expect(results.filter(r => r.deduped)).toHaveLength(2);
    const child = await prisma.vpsBackupRecord.findUniqueOrThrow({ where: { id: results[0]!.recordId } });
    const jobs = await prisma.job.findMany({ where: { targetServerId: serverId } });
    expect(jobs).toMatchObject([{ id: child.jobId, payload: { recordId: child.id, retryOf: failed.id, paths: ["/etc"] } }]);
    const settle = async (status: "RUNNING" | "FAILED") => prisma.$transaction([
      prisma.vpsBackupRecord.update({ where: { id: child.id }, data: { status } }),
      prisma.job.update({ where: { id: child.jobId! }, data: { status } }),
    ]);
    await settle("RUNNING");
    expect(await retry()).toMatchObject({ recordId: child.id, status: "RUNNING", deduped: true });
    await settle("FAILED");
    expect((await retry()).recordId).not.toBe(child.id);
    await expect(retryVpsBackup(id, failed.id, session)).rejects.toMatchObject({ status: 404 });
  });

  it("recovers a local commit interrupted during delivery and lets the offsite sweep finish it", async () => {
    const recordId = await triggerVpsBackup(id, { backupType: "nginx-config" }, session);
    const record = await prisma.vpsBackupRecord.findUniqueOrThrow({ where: { id: recordId } });
    const claim = { id: record.jobId!, workerId: "interrupted", attempts: 1 };
    await prisma.job.update({
      where: { id: claim.id },
      data: { status: "RUNNING", workerId: claim.workerId, attempts: 1, leaseExpiresAt: new Date(Date.now() + 60_000) },
    });
    const controller = new AbortController();
    remote.put.mockImplementationOnce(() => {
      controller.abort(new Error("worker stopped"));
      controller.signal.throwIfAborted();
    });
    await expect(runVpsBackupRecord(recordId, {
      claim, signal: controller.signal, expectedServerId: id, expectedTeamId: id,
    })).rejects.toThrow("worker stopped");
    const saved = await prisma.vpsBackupRecord.findUniqueOrThrow({ where: { id: recordId } });
    expect(saved).toMatchObject({ status: "COMPLETED", offsiteKey: null, fileSize: "128", jobId: claim.id });
    expect(await readFile(join(root, saved.localPath!))).toEqual(payload);

    await prisma.job.update({ where: { id: claim.id }, data: { leaseExpiresAt: new Date("1900-01-01") } });
    const recovery = { staleBefore: new Date("1901-01-01"), handlers: staleJobHandlers };
    const result = await recoverStaleRunningJobs(recovery);
    expect(result.completed).toContain(claim.id);
    expect(result.failed).not.toContain(claim.id);
    expect(await prisma.job.findUniqueOrThrow({ where: { id: claim.id } })).toMatchObject({
      status: "COMPLETED", errorMessage: null, completedAt: saved.completedAt,
      result: { fileSize: "128", checksumSha256: saved.checksumSha256, localPath: saved.localPath },
    });
    expect((await recoverStaleRunningJobs(recovery)).completed).not.toContain(claim.id);
    const events = await prisma.jobEvent.findMany({ where: { jobId: claim.id, type: { in: ["completed", "failed"] } } });
    expect(events.map(e => e.type)).toEqual(["completed"]);

    remote.put.mockResolvedValue({ versionId: "copy" });
    await retryPendingVpsOffsiteUploads();
    expect(await prisma.vpsBackupRecord.findUniqueOrThrow({ where: { id: recordId } })).toMatchObject({
      status: "COMPLETED", offsiteVersionId: "copy", offsiteKey: expect.stringContaining(recordId),
    });
    expect(remote.exec).toHaveBeenCalledTimes(2);
    await prisma.job.delete({ where: { id: claim.id } });
    expect((await prisma.vpsBackupRecord.findUniqueOrThrow({ where: { id: recordId } })).jobId).toBeNull();
  });

  it("checks grants and ownership again when listing records and schedules after a transfer", async () => {
    await prisma.vpsBackupRecord.create({ data: { serverId: id, backupType: "custom", paths: ["/private"] } });
    await prisma.vpsBackupSchedule.create({ data: {
      serverId: id, name: id, cronExpression: "0 3 * * *", backupType: "custom", paths: ["/private"], status: "PAUSED",
    } });
    const records = () => listVpsBackupRecords(id, session);
    const schedules = () => listVpsBackupSchedules(id, session);
    expect((await records()).length).toBeGreaterThan(0);
    expect(await schedules()).toHaveLength(1);
    await prisma.vpsBackupSchedule.createMany({ data: Array.from({ length: 500 }, (_, i) => ({
      serverId: id, name: id + i, cronExpression: "0 3 * * *", backupType: "custom", paths: ["/private"], status: "PAUSED",
    })) });
    expect(new Set((await schedules()).map(row => row.id)).size).toBe(501);
    await prisma.userServerAccess.create({ data: { userId: id, serverId: id, canRead: false } });
    expect(await records()).toEqual([]);
    expect(await schedules()).toEqual([]);
    await prisma.$transaction([
      prisma.server.update({ where: { id }, data: { teamId: other } }),
      prisma.userServerAccess.deleteMany({ where: { serverId: id } }),
      prisma.vpsBackupRecord.create({ data: { serverId: id, backupType: "files", offsiteKey: "other-private" } }),
      prisma.vpsBackupSchedule.updateMany({ where: { serverId: id }, data: { paths: ["/other-private"] } }),
    ]);
    expect(await records()).toEqual([]);
    expect(await schedules()).toEqual([]);
  });
});
