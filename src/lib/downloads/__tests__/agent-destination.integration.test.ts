// @vitest-environment node
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { listOperationTaskResult } from "@/lib/operation-task/service";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { cancelDownloadTask } from "../cancel";
import { controlDownloadTask } from "../control";
import { listDownloadTasks, listRecentDownloads } from "../service";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("downloads after re-pairing an Agent drive", () => {
  const id = randomUUID();
  const root = "v2:" + "a".repeat(64);
  const otherRoot = "v2:" + "b".repeat(64);
  const session: SessionPayload = { userId: id, username: id, roles: ["admin"], currentTeamId: id, mustChangePassword: false };
  const task = {
    serverId: id, createdBy: id, teamId: id, agentStorageNodeId: id, agentRootIdentity: root,
    targetPath: "/folder", fileName: "file.zip", url: "https://files.invalid/file.zip",
    relayMode: true, transferManifest: { cleanupComplete: true },
  };

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id, slug: id, name: id } });
    await prisma.user.create({ data: { id, username: id, passwordHash: "unused" } });
    await prisma.server.create({ data: {
      id, teamId: id, name: id, host: "fixture.invalid", username: "fixture", managementMode: "AGENT",
      storageNode: { create: { name: "direct", teamId: id, driver: "SFTP", basePath: "/" } },
    } });
    for (const [node, rootIdentity] of [[id, root], [id + "-other", otherRoot]] as const) {
      await prisma.storageNode.create({ data: { id: node, name: node, teamId: id, driver: "AGENT", basePath: "/" } });
      await prisma.agentFileShare.create({ data: { serverId: id, storageNodeId: node, rootIdentity, teamId: id } });
    }
  });

  it("keeps history and purge while withdrawing file links, including on refresh without an aria2 gid", async () => {
    const { id: taskId } = await prisma.downloadTask.create({ data: { ...task, status: "COMPLETED" } });
    const list = async () => (await listDownloadTasks(session, { taskId }, "en")).tasks[0];
    const refresh = () => controlDownloadTask(session, { taskId, action: "refresh" }, "en");
    expect(await list()).toMatchObject({ destinationChanged: false, downloadAccess: { href: expect.any(String) } });
    expect(await refresh()).toMatchObject({ downloadAccess: { href: expect.any(String) } });
    const where = { storageNodeId: id };
    try {
      for (const rootIdentity of [null, otherRoot]) {
        await prisma.agentFileShare.update({ where, data: { rootIdentity } });
        const history = await list();
        expect(history).toMatchObject({ id: taskId, destinationChanged: true, downloadAccess: null, canDelete: true });
        expect(JSON.stringify(history)).not.toContain("v2:");
        expect(await refresh()).toMatchObject({ destinationChanged: true, downloadAccess: null });
      }
      await expect(cancelDownloadTask(session, taskId, true, "en")).resolves.toMatchObject({ purged: true });
    } finally {
      await prisma.agentFileShare.update({ where, data: { rootIdentity: root } });
    }
  });

  it("fills recent downloads past a page of stale, unbound or wrong-drive entries", async () => {
    const rows = Array.from({ length: 58 }, (_, i) => ({
      ...task, id: id + "-recent-" + i, status: "COMPLETED" as const,
      updatedAt: new Date(Date.UTC(2030, 0, 1, 0, 0, 58 - i)),
      agentRootIdentity: i >= 50 ? root : i % 2 ? otherRoot : null,
    }));
    await prisma.downloadTask.createMany({ data: rows });
    const recent = await listRecentDownloads(session);
    expect(recent.map(row => row.id)).toEqual(rows.slice(50).map(row => row.id));
  });

  it("keeps both executor and standalone task links but withdraws retries for a different Agent root", async () => {
    const standalone = await prisma.downloadTask.create({ data: { ...task, status: "FAILED", agentRootIdentity: null } });
    const linked = await prisma.job.create({ data: {
      type: "download.execute", createdBy: id, teamId: id, targetServerId: id, title: id, payload: {}, status: "FAILED",
      downloadTask: { create: { ...task, status: "FAILED", agentRootIdentity: otherRoot } },
    }, include: { downloadTask: true } });
    const { tasks } = await listOperationTaskResult({ status: "failed" }, session);
    for (const taskId of [standalone.id, linked.downloadTask!.id]) {
      const row = tasks.find(t => t.href === `/downloads?taskId=${taskId}`);
      expect(row).toBeDefined();
      expect(row?.action).toBeUndefined();
    }
    expect(JSON.stringify(tasks)).not.toContain("v2:");
  });
});
