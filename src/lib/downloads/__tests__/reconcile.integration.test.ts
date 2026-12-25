// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { directEndpointIdentity } from "../direct-identity";
import { reconcileStaleRunningDownloadTasks } from "../reconcile";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

const fixture = vi.hoisted(() => ({ failIndex: false, published: false, renames: 0 }));
vi.mock("@/lib/ssh/client", () => ({
  buildSshParamsFromServer: async () => ({}),
  execRemoteCommand: async ({ command }: { command: string }) => {
    if (command.includes("mv -fT -- /proc/self/fd/8/body")) {
      if (!fixture.published) fixture.renames++;
      fixture.published = true;
      return { stdout: "PUBLISHED", exitCode: 0 };
    }
    return { stdout: `${fixture.published ? "COMPLETED" : "READY"}\n0\n/data/empty.bin`, exitCode: 0 };
  },
}));
vi.mock("@/lib/downloads/helpers", async (original) => {
  const actual = await original<typeof import("../helpers")>();
  return { ...actual, indexDownloadedFileEntry: async (...args: Parameters<typeof actual.indexDownloadedFileEntry>) => {
    await actual.indexDownloadedFileEntry(...args);
    if (fixture.failIndex) throw new Error("injected index failure");
  } };
});

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("download recovery PostgreSQL transaction", () => {
  const id = `download-audit-${randomUUID()}`;
  let ready = false;
  let findMany: typeof prisma.downloadTask.findMany;
  beforeAll(async () => {
    assertDisposableTestDatabase();
    findMany = prisma.downloadTask.findMany.bind(prisma.downloadTask);
    await prisma.server.create({ data: { id, name: id, host: "192.0.2.1", port: 22, username: "fixture", connectionType: "PASSWORD", enabled: false } });
    await prisma.storageNode.create({ data: { id, name: id, driver: "SFTP", serverId: id, basePath: "/data" } });
    const server = await prisma.server.findUniqueOrThrow({ where: { id }, include: { storageNode: true } });
    const launched = { directEndpoint: directEndpointIdentity(server), phase: "dispatched", cleanupComplete: true, receiptVersion: 2 };
    await prisma.downloadTask.create({ data: { id, serverId: id, url: "https://example.invalid/empty.bin", targetPath: "/data", status: "RUNNING", pid: 123,
      transferManifest: launched, updatedAt: new Date(0) } });
    ready = true;
  });
  beforeEach(() => {
    vi.spyOn(prisma.downloadTask, "findMany").mockImplementation((args) => findMany({ ...args, where: { ...args?.where, id } }) as never);
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    if (ready) {
      await prisma.storageNode.delete({ where: { id } });
      await prisma.server.delete({ where: { id } });
    }
  });

  it("rolls back a failed index, retries once, and preserves a zero-byte result", async () => {
    fixture.failIndex = true;
    expect(await reconcileStaleRunningDownloadTasks()).toEqual({ completed: 0, failed: 0, ids: [] });
    expect((await prisma.downloadTask.findUniqueOrThrow({ where: { id } })).status).toBe("RUNNING");
    expect(await prisma.fileEntry.count({ where: { storageNodeId: id } })).toBe(0);
    expect(fixture.published).toBe(true);

    fixture.failIndex = false;
    expect(await reconcileStaleRunningDownloadTasks()).toEqual({ completed: 1, failed: 0, ids: [id] });
    expect(await prisma.downloadTask.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "COMPLETED", fileSize: "0", completedBytes: "0" });
    expect(await prisma.fileEntry.findFirst({ where: { storageNodeId: id } })).toMatchObject({ relativePath: "empty.bin", size: BigInt(0) });
    expect(await reconcileStaleRunningDownloadTasks()).toEqual({ completed: 0, failed: 0, ids: [] });
    expect(await prisma.fileEntry.count({ where: { storageNodeId: id } })).toBe(1);
    expect(fixture.renames).toBe(1);
  });
});
