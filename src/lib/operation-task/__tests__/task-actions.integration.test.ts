// @vitest-environment node
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import type { TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { listDownloadTasks } from "@/lib/downloads/service";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { listOperationTaskResult } from "../service";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("task source actions", () => {
  const key = randomUUID();
  const member: TeamSession = {
    userId: key, roles: [], currentTeamId: key,
    permissions: ["task:read", "server:read", "storage:read", "storage:write", "storage:delete"],
  };
  const admin: TeamSession = { userId: key, currentTeamId: key, roles: ["admin"] };
  const owner = { createdBy: key, teamId: key };
  const signedUrl = "https://files.invalid/sensitive-path?signature=private-signature";
  const task = { ...owner, serverId: key, url: signedUrl, targetPath: "/storage/team" };
  const ids = {
    running: key + "-running", hidden: key + "-hidden", failed: key + "-failed", backup: key + "-backup",
  };

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id: key, slug: key, name: key } });
    await prisma.user.create({ data: { id: key, username: key, passwordHash: "not-a-login-hash" } });
    await prisma.server.create({ data: { id: key, teamId: key, name: key, host: "files.invalid", username: "fixture" } });
    await prisma.storageNode.create({ data: {
      id: key, teamId: key, serverId: key, name: key, driver: "SFTP", basePath: "/storage",
      accessGrants: { create: { userId: key, pathPrefix: "team", canRead: true, canWrite: true, canDelete: true } },
    } });
    await prisma.job.create({ data: {
      ...owner, id: key, type: "download.execute", targetServerId: key, status: "RUNNING", payload: {},
      title: "Fetch archive", progress: "starting", events: { create: { type: "claimed", message: "claimed" } },
      downloadTask: { create: {
        ...task, id: ids.running, directStorageNodeId: key, status: "RUNNING", completedBytes: "1", totalBytes: "3",
      } },
    } });
    await prisma.job.create({ data: {
      ...owner, id: key + "-private", type: "download.execute", targetServerId: key, status: "FAILED",
      payload: {}, title: "Private job", errorMessage: "executor failed",
      downloadTask: { create: {
        ...task, id: ids.hidden, status: "FAILED", targetPath: "/storage/private", errorMessage: "hidden diagnostic",
      } },
    } });
    // Legacy downloads may have neither a job nor a saved drive binding or filename.
    await prisma.downloadTask.create({ data: {
      ...task, id: ids.failed, status: "FAILED", progress: "60%", errorMessage: `Network failure ${signedUrl}`,
    } });
    await prisma.job.create({ data: {
      ...owner, id: key + "-copy", type: "backup.create", status: "FAILED", payload: {}, title: "Daily backup",
      backupRecord: { create: {
        ...owner, id: ids.backup, type: "DATABASE", status: "FAILED", filePath: "daily.sql", errorMessage: "backup timeout",
      } },
    } });
  });

  it("uses detail progress and failures even when the status agrees, keeps events and redacts signed URLs", async () => {
    const result = await listOperationTaskResult({}, member);
    expect(result.tasks.find(row => row.sourceId === key)).toMatchObject({
      eventCount: 1, progress: "33.3%", href: `/downloads?taskId=${ids.running}`,
      action: { kind: "cancelDownload", id: ids.running },
    });
    expect(result.tasks.find(row => row.sourceId === ids.failed)).toMatchObject({
      title: ids.failed, progress: "Network failure [URL]", href: `/downloads?taskId=${ids.failed}`,
      action: { kind: "retryDownload", id: ids.failed },
    });
    expect(JSON.stringify(result)).not.toMatch(/private-signature|sensitive-path|hidden diagnostic|backup timeout/);
    expect(JSON.stringify(result)).not.toContain(ids.hidden);
    const found = await listOperationTaskResult({ q: "Network failure" }, member);
    expect(found.tasks.map(row => row.id)).toEqual([`download:${ids.failed}`]);
    expect((await listOperationTaskResult({ q: "hidden diagnostic" }, member)).tasks).toEqual([]);
  });

  it("rechecks read, write, delete and server connect permissions before offering actions", async () => {
    const writeOnly = await listOperationTaskResult({}, { ...member, permissions: ["task:read", "storage:write"] });
    expect(writeOnly.tasks.some(row => row.href || row.action)).toBe(false);
    const noDelete = await listOperationTaskResult({}, {
      ...member, permissions: ["task:read", "server:read", "storage:read", "storage:write"],
    });
    expect(noDelete.tasks.find(row => row.sourceId === key)?.action).toBeUndefined();
    expect(noDelete.tasks.find(row => row.sourceId === ids.failed)?.action?.kind).toBe("retryDownload");
    const grant = { userId: key, serverId: key };
    await prisma.userServerAccess.create({ data: { ...grant, canRead: true, canConnect: false } });
    try {
      const restricted = await listOperationTaskResult({}, member);
      expect(restricted.tasks.filter(row => row.href)).toHaveLength(2);
      expect(restricted.tasks.some(row => row.action)).toBe(false);
      const page = await listDownloadTasks({ ...member, username: key, mustChangePassword: false }, {}, "en");
      expect(page.tasks).toHaveLength(2);
      expect(page.tasks.every(row => !row.canControl && !row.canDelete)).toBe(true);
    } finally {
      await prisma.userServerAccess.delete({ where: { userId_serverId: grant } });
    }
  });

  it("applies the original path ACL when focusing a single download", async () => {
    const session = { ...member, username: key, mustChangePassword: false };
    expect((await listDownloadTasks(session, { taskId: ids.hidden }, "en")).tasks).toEqual([]);
    const visible = await listDownloadTasks(session, { taskId: ids.failed }, "en");
    expect(visible.tasks.map(row => row.id)).toEqual([ids.failed]);
    expect(visible.tasks[0]).toMatchObject({ canControl: true, canDelete: true });
    const limited = await listDownloadTasks({ ...session, permissions: ["storage:read", "storage:write"] }, {}, "en");
    expect(limited.tasks.map(row => [row.canControl, row.canDelete])).toEqual([[true, false], [true, false]]);
  });

  it("uses the backup record id for retries and the executor id for its journal", async () => {
    const result = await listOperationTaskResult({ status: "failed" }, admin);
    expect(result.tasks.find(row => row.sourceId === key + "-copy")).toMatchObject({
      id: `job:${key}-copy`, progress: "backup timeout",
      action: { kind: "retryBackup", id: ids.backup }, href: `/backups?record=${ids.backup}#backup-${ids.backup}`,
    });
  });
});
