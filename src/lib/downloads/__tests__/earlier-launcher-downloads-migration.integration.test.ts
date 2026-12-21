// @vitest-environment node
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { execRemoteCommand } from "@/lib/ssh/client";
import { controlDownloadTask } from "../control";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";

vi.mock("@/lib/ssh/client", async original => ({
  ...await original<typeof import("@/lib/ssh/client")>(),
  buildSshParamsFromServer: vi.fn(async () => ({})),
  execRemoteCommand: vi.fn(),
}));

const MIGRATION = "20261221010200_fail_direct_downloads_of_earlier_launchers";

/**
 * Launchers from before the private launch directory kept a direct download's receipts in the host's shared /tmp,
 * which the hub no longer reads. A task such a launcher left running fails with the reason instead of being probed.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("direct downloads an earlier launcher left running", () => {
  const id = "w3compat-" + randomUUID();
  const admin: SessionPayload = { userId: id, username: id, roles: ["admin"], currentTeamId: id, mustChangePassword: false };
  const launched = { directEndpoint: "endpoint", phase: "dispatched", cleanupComplete: true };
  const task = (data: Partial<Prisma.DownloadTaskUncheckedCreateInput>) => prisma.downloadTask.create({ data: {
    teamId: id, createdBy: id, serverId: id, directStorageNodeId: id, url: "https://fixture.invalid/item", targetPath: "/drive",
    status: "RUNNING", pid: 123, ...data,
  } });

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.user.create({ data: { id, username: id, passwordHash: "fixture" } });
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await prisma.server.create({ data: { id, teamId: id, name: id, host: "earlier-launcher.invalid", username: "fixture" } });
    await prisma.storageNode.create({ data: { id, name: id, teamId: id, serverId: id, basePath: "/drive", driver: "SFTP" } });
  });
  afterAll(async () => {
    await prisma.downloadTask.deleteMany({ where: { createdBy: id } });
    await prisma.storageNode.deleteMany({ where: { id } });
    await prisma.server.deleteMany({ where: { id } });
    await prisma.team.deleteMany({ where: { id } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.$disconnect();
  });

  it("fails each such task with the reason and leaves current launches, relays and finished tasks alone", async () => {
    const earlier = [
      await task({}),
      await task({ transferManifest: launched }),
      await task({ transferManifest: { ...launched, receiptVersion: 1 } }),
    ];
    const current = await task({ transferManifest: { ...launched, receiptVersion: 2 } });
    const relay = await task({ relayMode: true, aria2Gid: "0000000000000001", pid: null });
    const queued = await task({ status: "PENDING", pid: null });
    const finished = await task({ status: "COMPLETED" });

    // No platform language row is visible to the statement, so it words the reason in the built-in default.
    await applyMigrationSql(MIGRATION, { download_tasks: `"createdBy" = '${id}'`, settings: "false" });

    for (const row of earlier) {
      expect(await prisma.downloadTask.findUnique({ where: { id: row.id } }))
        .toMatchObject({ status: "FAILED", errorMessage: "下载在升级前启动，已无法确认结果，请重新下载" });
    }
    for (const row of [current, relay, queued, finished]) {
      expect(await prisma.downloadTask.findUnique({ where: { id: row.id } })).toEqual(row);
    }
    // The hub reports the outcome as stored and no longer asks the host about it.
    await expect(controlDownloadTask(admin, { action: "refresh", taskId: earlier[0]!.id }, "zh")).resolves.toMatchObject({ status: "FAILED" });
    expect(execRemoteCommand).not.toHaveBeenCalled();
  });
});
