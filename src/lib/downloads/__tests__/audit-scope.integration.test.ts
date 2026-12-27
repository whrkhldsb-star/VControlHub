// @vitest-environment node
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { listDownloadTasks } from "../service";
import { cancelDownloadTask } from "../cancel";
import { createDownloadTasks, planDownloads } from "../create";
import * as worker from "../execution-worker";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("download audit ownership and source addresses", () => {
  const [userId, teamId, serverId] = [randomUUID(), randomUUID(), randomUUID()];
  const admin: SessionPayload = { userId, username: userId, roles: ["admin"], currentTeamId: null, mustChangePassword: false };
  // A literal address needs no DNS. These tests enqueue and cancel before a worker can dispatch.
  const origin = "https://93.184.216.34";
  const url = origin + "/private-path?token=private-signature";
  const plan = planDownloads({ serverId, url, targetPath: "/storage/test" })!;

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id: teamId, name: teamId, slug: teamId } });
    await prisma.user.create({ data: { id: userId, username: userId, passwordHash: "invalid" } });
    await prisma.server.create({ data: {
      id: serverId, name: serverId, teamId, host: "fixture.invalid", username: "fixture", password: "fixture",
      storageNode: { create: { name: serverId, teamId, basePath: "/storage", driver: "SFTP" } },
    } });
  });

  it("stamps the owner and server even in the all-customers view and retains the usable URL only on the task", async () => {
    const taskId = (await createDownloadTasks(admin, plan, "en")).taskId!;
    expect(await prisma.downloadTask.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({ url, teamId, serverId });
    await cancelDownloadTask(admin, taskId, false, "en");
    await cancelDownloadTask(admin, taskId, true, "en");
    const records = await prisma.auditLog.findMany({
      where: { actorId: userId, detail: { path: ["taskId"], equals: taskId } },
    });
    expect(records.map(row => row.action).sort()).toEqual(["download.cancel", "download.create", "download.purge"]);
    for (const record of records) {
      expect(record).toMatchObject({ teamId, detail: { serverId, taskId, url: origin } });
      expect(JSON.stringify(record.detail)).not.toContain("private-");
    }
  });

  it("does not copy sibling URLs into each task or reveal old batches and drive identities", async () => {
    const sibling = origin + "/sibling?token=other-signature";
    const batchUrls = [url, sibling];
    const batch = planDownloads({ serverId, url, isBatch: true, batchUrls, targetPath: "/storage/test" })!;
    const { taskIds } = await createDownloadTasks(admin, batch, "en");
    const rows = await prisma.downloadTask.findMany({ where: { id: { in: taskIds } } });
    expect(rows.map(row => row.url).sort()).toEqual([...batchUrls].sort());
    expect(rows.every(row => row.isBatch && row.batchUrls === null)).toBe(true);

    const taskId = taskIds[0]!;
    await prisma.downloadTask.update({
      where: { id: taskId }, data: { batchUrls: JSON.stringify(batchUrls), agentRootIdentity: "old-root" },
    });
    const { tasks } = await listDownloadTasks(admin, { taskId }, "en");
    expect(tasks).toMatchObject([{ id: taskId, url, isBatch: true, batchUrls: null }]);
    expect(tasks[0]).not.toHaveProperty("agentRootIdentity");
    expect(JSON.stringify(tasks)).not.toContain("other-signature");
  });

  it("also scopes a failed dispatch and removes signed links quoted by the queue", async () => {
    const enqueue = vi.spyOn(worker, "enqueueDownloadExecutionJob").mockRejectedValueOnce(new Error("Unavailable " + url));
    try {
      await expect(createDownloadTasks(admin, plan, "en")).rejects.toMatchObject({ message: expect.stringContaining("Unavailable [URL]") });
    } finally {
      enqueue.mockRestore();
    }
    expect(await prisma.auditLog.findFirstOrThrow({ where: { action: "download.dispatch_failed", actorId: userId } }))
      .toMatchObject({ teamId, detail: { serverId, errorMessage: "Unavailable [URL]" } });
  });
});
