// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";
import { listMediaPage } from "../library-query";

const MIGRATION = "20261222030900_media_items_without_their_file_entry";

/**
 * Media rows the scan wrote before 2026-11-21 name their file by node and path only. The migration links each to the
 * file entry there, merges one that a later scan duplicated into the linked row (favorite and tags kept), and drops
 * one whose file entry is gone, as the library drops a linked row whose entry is gone.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("media rows without their file entry", () => {
  const nodeId = "w5c-media-" + randomUUID();
  // The statements run over this suite's rows only: other suites share the database.
  const migrate = () => applyMigrationSql(MIGRATION, { media_items: `"storageNodeId" = '${nodeId}'` });
  const rows = () => prisma.mediaItem.findMany({ where: { storageNodeId: nodeId }, orderBy: { relativePath: "asc" } });
  const entry = (relativePath: string, data: { isDeleted?: boolean; entryType?: "FILE" | "DIRECTORY" } = {}) =>
    prisma.fileEntry.create({ data: { storageNodeId: nodeId, relativePath, name: relativePath.split("/").at(-1)!, entryType: "FILE", mimeType: "image/jpeg", size: 1, ...data } });
  const media = (relativePath: string, data: { fileEntryId?: string; favorite?: boolean; tags?: string[]; createdAt?: Date } = {}) =>
    prisma.mediaItem.create({ data: { storageNodeId: nodeId, relativePath, name: relativePath.split("/").at(-1)!, mimeType: "image/jpeg", mediaType: "image", ...data } });

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.storageNode.create({ data: { id: nodeId, name: nodeId, driver: "LOCAL", basePath: `/tmp/${nodeId}` } });
  });
  afterAll(async () => {
    await prisma.mediaItem.deleteMany({ where: { storageNodeId: nodeId } });
    await prisma.fileEntry.deleteMany({ where: { storageNodeId: nodeId } });
    await prisma.storageNode.deleteMany({ where: { id: nodeId } });
    await prisma.$disconnect();
  });

  it("are linked, merged into the row a later scan added, or dropped when their file is gone", async () => {
    const plain = await entry("a/plain.jpg");
    const recycled = await entry("b/recycled.jpg", { isDeleted: true });
    const scanned = await entry("c/scanned-again.jpg");
    const twice = await entry("d/twice.jpg");
    await entry("e/now-a-folder.jpg", { entryType: "DIRECTORY" });
    await media("a/plain.jpg", { favorite: true, tags: ["trip"] });
    await media("b/recycled.jpg");
    // A later scan added a linked row beside the old one; the person had marked the old one.
    const linked = await media("c/scanned-again.jpg", { fileEntryId: scanned.id, tags: ["new"] });
    await media("c/scanned-again.jpg", { favorite: true, tags: ["trip", "new"] });
    // Two old rows for one file: the older stays.
    const older = await media("d/twice.jpg", { tags: ["x"], createdAt: new Date(Date.now() - 60_000) });
    await media("d/twice.jpg", { tags: ["y"] });
    await media("e/now-a-folder.jpg", { favorite: true });
    await media("f/deleted-for-good.jpg", { favorite: true, tags: ["gone"] });

    await migrate();
    const migrated = await rows();
    expect(migrated.map(row => [row.relativePath, row.fileEntryId, row.favorite, row.tags])).toEqual([
      ["a/plain.jpg", plain.id, true, ["trip"]],
      ["b/recycled.jpg", recycled.id, false, []],
      ["c/scanned-again.jpg", scanned.id, true, ["new", "trip"]],
      ["d/twice.jpg", twice.id, false, ["x", "y"]],
    ]);
    expect(migrated.find(row => row.fileEntryId === scanned.id)!.id).toBe(linked.id);
    expect(migrated.find(row => row.fileEntryId === twice.id)!.id).toBe(older.id);
    await migrate();
    expect(await rows()).toEqual(migrated);

    // The library lists the linked files; the recycled one is hidden, not lost.
    const page = await listMediaPage({ pageSize: 200 });
    expect(page.media.filter(item => item.storageNodeId === nodeId).map(item => item.relativePath).sort())
      .toEqual(["a/plain.jpg", "c/scanned-again.jpg", "d/twice.jpg"]);
  });
});
