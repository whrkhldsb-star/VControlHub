// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { tryAcquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { pruneOldVpsBackupRecords } from "../vps-backup-service";
import { pruneAfterBackup } from "../vps-backup-job-worker";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

/**
 * Retention never removes a server's last good backup of a type. With backups
 * failing for longer than the window, every completed one was older than the
 * cutoff and age alone deleted them all.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("VPS backup retention floor (PostgreSQL)", () => {
  const prefix = `vbr-${randomUUID().slice(0, 8)}`;
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.server.create({ data: { id: prefix, name: prefix, host: "vbr.test", username: "root", tags: [] } });
    await prisma.vpsBackupRecord.createMany({
      data: [
        { id: `${prefix}-full-old`, serverId: prefix, backupType: "full", status: "COMPLETED", completedAt: daysAgo(30) },
        { id: `${prefix}-full-new`, serverId: prefix, backupType: "full", status: "COMPLETED", completedAt: daysAgo(20) },
        { id: `${prefix}-files`, serverId: prefix, backupType: "files", status: "COMPLETED", completedAt: daysAgo(25) },
        { id: `${prefix}-failed`, serverId: prefix, backupType: "full", status: "FAILED", completedAt: daysAgo(1) },
      ],
    });
  });

  it("keeps the newest completed backup of each type however old", async () => {
    const release = await tryAcquireAdvisoryLock("vps-backup-artifact", prefix + "-full-old");
    expect(release).toBeTruthy();
    try {
      await expect(pruneOldVpsBackupRecords(prefix, 7)).resolves.toBe(0);
      expect(await prisma.vpsBackupRecord.findUnique({ where: { id: prefix + "-full-old" } })).toBeTruthy();
    } finally {
      await release?.();
    }
    await expect(pruneOldVpsBackupRecords(prefix, 7)).resolves.toBe(1);
    const left = (await prisma.vpsBackupRecord.findMany({ where: { serverId: prefix }, select: { id: true } })).map((row) => row.id).sort();
    expect(left).toEqual([`${prefix}-failed`, `${prefix}-files`, `${prefix}-full-new`].sort());
  });

  it.each([false, true])("resumes after unlink and before finalization (offsite copy %s)", async hasOffsite => {
    const root = await mkdtemp(join(tmpdir(), "vch-prune-"));
    vi.stubEnv("VCH_STORAGE_ROOT", root);
    const id = prefix + (hasOffsite ? "-remote" : "-local");
    const localPath = "storage/vps-backups/" + id;
    const receipt = hasOffsite ? {
      offsiteKey: id + ".gz", offsiteDestination: "bucket", offsiteVersionId: "version", offsiteSize: "128",
    } : {};
    const where = { id };
    try {
      await mkdir(join(root, "storage/vps-backups"), { recursive: true });
      await writeFile(join(root, localPath), Buffer.alloc(128));
      await prisma.vpsBackupRecord.create({ data: {
        id, serverId: prefix, backupType: "files", status: "COMPLETED", localPath, completedAt: daysAgo(40), ...receipt,
      } });
      const interrupted = vi.spyOn(prisma.vpsBackupRecord, "deleteMany").mockRejectedValueOnce(new Error("commit interrupted"));
      expect(await pruneOldVpsBackupRecords(prefix, 7)).toBe(0);
      interrupted.mockRestore();
      expect(existsSync(join(root, localPath))).toBe(false);
      expect(await prisma.vpsBackupRecord.findUniqueOrThrow({ where })).toMatchObject({
        status: "PRUNING", localDeleteRequestedAt: expect.any(Date), localPath, ...receipt,
        errorMessage: expect.stringContaining("commit interrupted"),
      });
      // The original intent survives a changed policy and ENOENT on retry.
      expect(await pruneOldVpsBackupRecords(prefix, 365)).toBe(1);
      const after = await prisma.vpsBackupRecord.findUnique({ where });
      if (hasOffsite) expect(after).toMatchObject({
        status: "COMPLETED", localPath: null, localDeleteRequestedAt: null, errorMessage: null, ...receipt,
      });
      else expect(after).toBeNull();
      expect(await pruneOldVpsBackupRecords(prefix, 7)).toBe(0);
      expect(await prisma.vpsBackupRecord.findUnique({ where: { id: prefix + "-files" } })).toBeTruthy();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await prisma.vpsBackupRecord.deleteMany({ where });
      await rm(root, { recursive: true, force: true });
    }
  });

  it("prunes a scheduled backup's history by its own schedule, not the server's first", async () => {
    // A paused 1-day schedule created first set the cutoff for an active
    // 30-day schedule's backups.
    const server = `${prefix}-sched`;
    await prisma.server.create({ data: { id: server, name: server, host: "vbr2.test", username: "root", tags: [] } });
    await prisma.vpsBackupSchedule.create({ data: { id: `${server}-paused`, serverId: server, name: "short", cronExpression: "0 3 * * *", backupType: "full", paths: [], retentionDays: 1, status: "PAUSED" } });
    await prisma.vpsBackupSchedule.create({ data: { id: `${server}-active`, serverId: server, name: "long", cronExpression: "0 4 * * *", backupType: "full", paths: [], retentionDays: 30 } });
    await prisma.vpsBackupRecord.createMany({
      data: [
        { id: `${server}-5d`, serverId: server, scheduleId: `${server}-active`, backupType: "full", status: "COMPLETED", completedAt: daysAgo(5) },
        { id: `${server}-40d`, serverId: server, scheduleId: `${server}-active`, backupType: "full", status: "COMPLETED", completedAt: daysAgo(40) },
        { id: `${server}-now`, serverId: server, scheduleId: `${server}-active`, backupType: "full", status: "COMPLETED", completedAt: new Date() },
        { id: `${server}-manual-5d`, serverId: server, backupType: "full", status: "COMPLETED", completedAt: daysAgo(5) },
        { id: `${server}-manual-40d`, serverId: server, backupType: "full", status: "COMPLETED", completedAt: daysAgo(40) },
      ],
    });
    try {
      await pruneAfterBackup(`${server}-now`);
      await pruneAfterBackup(`${server}-manual-5d`);
      const left = (await prisma.vpsBackupRecord.findMany({ where: { serverId: server }, select: { id: true } })).map((row) => row.id).sort();
      expect(left).toEqual([`${server}-5d`, `${server}-manual-5d`, `${server}-manual-40d`, `${server}-now`].sort());
    } finally {
      await prisma.vpsBackupRecord.deleteMany({ where: { serverId: server } });
      await prisma.vpsBackupSchedule.deleteMany({ where: { serverId: server } });
      await prisma.server.deleteMany({ where: { id: server } });
    }
  });
});
