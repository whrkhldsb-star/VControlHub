// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

/**
 * Deleting a storage node whose recycle bin still holds files: their media
 * rows (no foreign key to the file entry, so they stay until a rescan) hit
 * the node's RESTRICT key and the delete failed with a database error; the
 * version rows went by cascade but their blobs stayed on disk.
 *
 * Removing a node is an unmount: the node and its index rows (live and
 * recycled) go, the files on the disk it pointed at stay where they are. The
 * one thing that still refuses it is a share link someone may be using.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("deleting a storage node (PostgreSQL)", () => {
  const nodeId = `dn${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const entryId = `${nodeId}e`;
  let versionDir = "";
  let prisma: typeof import("@/lib/db").prisma;

  beforeAll(async () => {
    assertDisposableTestDatabase();
    versionDir = await mkdtemp(path.join(tmpdir(), "vch-dn-versions-"));
    process.env.FILE_VERSION_DIR = versionDir;
    ({ prisma } = await import("@/lib/db"));
    await prisma.storageNode.create({ data: { id: nodeId, name: nodeId, driver: "LOCAL", basePath: path.join(versionDir, "root"), isDefault: false } });
    await prisma.fileEntry.create({ data: { id: entryId, storageNodeId: nodeId, name: "clip.mp4", relativePath: "clip.mp4", entryType: "FILE", isDeleted: true } });
    await prisma.mediaItem.create({ data: { storageNodeId: nodeId, fileEntryId: entryId, name: "clip.mp4", relativePath: "clip.mp4", mimeType: "video/mp4", mediaType: "video" } });
    const blobRelativePath = `${nodeId}/${entryId}/v1.bin`;
    await prisma.fileVersion.create({ data: { fileEntryId: entryId, storageNodeId: nodeId, versionNumber: 1, name: "clip.mp4", relativePath: "clip.mp4", sizeBytes: BigInt(3), checksumSha256: "x", blobRelativePath, reason: "MANUAL" } });
    await mkdir(path.join(versionDir, nodeId, entryId), { recursive: true });
    await writeFile(path.join(versionDir, blobRelativePath), "old");
    // What the recycled row holds: still in place under the node's base path.
    await mkdir(path.join(versionDir, "root"), { recursive: true });
    await writeFile(path.join(versionDir, "root", "clip.mp4"), "recycled bytes");
  });
  afterAll(async () => {
    await rm(versionDir, { recursive: true, force: true });
  });

  // The delete waits for a writer that holds the node (or one of its rows) and judges what that writer
  // committed. A node made the default meanwhile is kept. A file indexed or restored meanwhile is only an
  // index row: the node is unmounted with it, and the row is counted among the removed ones.
  it.each([
    ["new file", { removedIndexEntries: 1 }],
    ["restore", { removedIndexEntries: 1 }],
    ["promotion", null],
  ] as const)("rechecks a concurrent %s under database locks", async (change, unmounted) => {
    const { deleteStorageNode } = await import("../service-nodes");
    const id = `${nodeId}-${change.replace(" ", "-")}`;
    // Not `versionDir/<node id>`: that is where the hub keeps the node's own version blobs, which do go.
    const root = path.join(versionDir, "roots", id);
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "file"), "bytes on disk");
    await prisma.storageNode.create({ data: { id, name: id, driver: "LOCAL", basePath: root } });
    if (change === "restore") {
      await prisma.fileEntry.create({ data: { id: `${id}-file`, name: "file", relativePath: "file", storageNodeId: id, entryType: "FILE", isDeleted: true } });
    }
    let signalWrite!: () => void;
    let allowCommit!: () => void;
    const wrote = new Promise<void>(resolve => { signalWrite = resolve; });
    const commit = new Promise<void>(resolve => { allowCommit = resolve; });
    const writer = prisma.$transaction(async tx => {
      if (change === "promotion") await tx.storageNode.update({ where: { id }, data: { isDefault: true } });
      else if (change === "restore") await tx.fileEntry.update({ where: { id: `${id}-file` }, data: { isDeleted: false } });
      else await tx.fileEntry.create({ data: { name: "file", relativePath: "file", storageNodeId: id, entryType: "FILE" } });
      signalWrite();
      await commit;
    });
    try {
      await Promise.race([wrote, writer]);
      const deleting = deleteStorageNode(id);
      const verdict = unmounted
        ? expect(deleting).resolves.toEqual({ deleted: true, ...unmounted })
        : expect(deleting).rejects.toMatchObject({ name: "BusinessError" });
      try {
        await vi.waitFor(async () => {
          const waiting = await prisma.$queryRaw<{ locked: boolean }[]>`
            SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
              AND wait_event_type = 'Lock' AND (query LIKE '%"StorageNode"%' OR query LIKE '%"file_entries"%')) AS locked`;
          expect(waiting[0]?.locked).toBe(true);
        }, { timeout: 3000 });
      } finally {
        allowCommit();
      }
      await writer;
      await verdict;
      expect(await prisma.storageNode.count({ where: { id } })).toBe(unmounted ? 0 : 1);
      expect(await prisma.fileEntry.count({ where: { storageNodeId: id } })).toBe(0);
      // Unmounted or kept, the bytes the node pointed at are never touched.
      expect(await readFile(path.join(root, "file"), "utf8")).toBe("bytes on disk");
    } finally {
      allowCommit();
      await writer;
      await prisma.storageNode.deleteMany({ where: { id } });
    }
  });

  it("refuses to unmount a node while one of its share links is still usable, and unmounts it once revoked", async () => {
    const { deleteStorageNode } = await import("../service-nodes");
    const id = `${nodeId}-shared`;
    const root = path.join(versionDir, "roots", id);
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "report.pdf"), "bytes on disk");
    await prisma.storageNode.create({ data: { id, name: id, driver: "LOCAL", basePath: root } });
    try {
      await prisma.fileEntry.create({ data: { name: "report.pdf", relativePath: "report.pdf", storageNodeId: id, entryType: "FILE" } });
      const share = await prisma.shareLink.create({ data: { storageNodeId: id, path: "report.pdf", name: "Quarterly report", tokenHash: `${id}-token` } });

      await expect(deleteStorageNode(id)).rejects.toMatchObject({ name: "BusinessError", message: expect.stringContaining("Quarterly report") });
      expect(await prisma.storageNode.count({ where: { id } })).toBe(1);
      expect(await prisma.fileEntry.count({ where: { storageNodeId: id } })).toBe(1);
      expect(await prisma.shareLink.count({ where: { id: share.id } })).toBe(1);

      // A revoked link no longer holds the node.
      await prisma.shareLink.update({ where: { id: share.id }, data: { revokedAt: new Date() } });
      await expect(deleteStorageNode(id)).resolves.toEqual({ deleted: true, removedIndexEntries: 1 });
      expect(await prisma.storageNode.count({ where: { id } })).toBe(0);
      expect(await prisma.shareLink.count({ where: { id: share.id } })).toBe(0);
      expect(await readFile(path.join(root, "report.pdf"), "utf8")).toBe("bytes on disk");
    } finally {
      await prisma.storageNode.deleteMany({ where: { id } });
    }
  });

  it.each(["pair", "claim"] as const)("waits for a deleting Agent node before locking its file binding on %s", async operation => {
    const { getFileChannel, pairFileShare } = await import("../agent-file-queue");
    const id = `${nodeId}-${operation}`;
    const tokenHash = "ab".repeat(32);
    await prisma.server.create({ data: {
      id, name: id, host: id + ".test", username: "files", managementMode: "AGENT", agentTokenHash: tokenHash,
    } });
    let attempt: Promise<boolean> | undefined;
    try {
      await prisma.storageNode.create({ data: {
        id, name: id, driver: "AGENT", basePath: "/",
        agentFileShare: { create: { serverId: id, agentHash: tokenHash, tokenHash: id, seenAt: new Date() } },
      } });
      await prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM "StorageNode" WHERE id = ${id} FOR UPDATE`;
        attempt = (operation === "pair"
          ? pairFileShare(id, { userId: id, username: id, currentTeamId: null, roles: ["admin"], mustChangePassword: false })
          : getFileChannel(id)).then(() => true, () => false);
        await vi.waitFor(async () => {
          // pg_stat_activity can keep the transaction's first snapshot, before the waiter connected.
          const [waiter] = await tx.$queryRaw<{ blocked: boolean }[]>`
            SELECT EXISTS (SELECT FROM pg_locks WHERE NOT granted
              AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS blocked`;
          expect(waiter?.blocked).toBe(true);
        }, { timeout: 3000 });
        // Deletion can take its cascading lock even with a live pair/claim waiting.
        await tx.$queryRaw`SELECT id FROM agent_file_shares WHERE "storageNodeId" = ${id} FOR UPDATE NOWAIT`;
        await tx.storageNode.delete({ where: { id } });
      });
      await expect(attempt).resolves.toBe(false);
    } finally {
      await attempt;
      await prisma.storageNode.deleteMany({ where: { id } });
      await prisma.server.deleteMany({ where: { id } });
    }
  });

  it("unmounts the node with its recycle-bin media rows and removes its version blobs, leaving the files on disk", async () => {
    const { deleteStorageNode } = await import("@/lib/storage/service-nodes");

    // The one recycled index row is what the node loses: reported, so the operator sees what was dropped.
    await expect(deleteStorageNode(nodeId)).resolves.toEqual({ deleted: true, removedIndexEntries: 1 });

    expect(await prisma.storageNode.count({ where: { id: nodeId } })).toBe(0);
    expect(await prisma.fileEntry.count({ where: { storageNodeId: nodeId } })).toBe(0);
    expect(await prisma.mediaItem.count({ where: { storageNodeId: nodeId } })).toBe(0);
    // The hub's own history blobs go with the node; the bytes under its base path are not the hub's to remove.
    await expect(stat(path.join(versionDir, nodeId))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(versionDir, "root", "clip.mp4"), "utf8")).toBe("recycled bytes");
  });
});
