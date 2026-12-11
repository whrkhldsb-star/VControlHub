// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { emptyMediaScanResult, scanMediaFromFileEntries, scanMediaPage } from "../service";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("media scan versus a committed deletion", () => {
  const node = randomUUID(), team = randomUUID();
  const fixture = Array.from({ length: 100 }, (_, i) => ({ id: `${node}-${i}`, storageNodeId: node, name: `${i}.png`,
    relativePath: `${i}.png`, entryType: "FILE" as const, mimeType: "image/png", size: BigInt(8) }));
  beforeAll(async () => {
    await prisma.team.create({ data: { id: team, name: team, slug: team } });
    await prisma.storageNode.create({ data: { id: node, teamId: team, driver: "LOCAL", name: "fixture", basePath: "/fixture" } });
    await prisma.fileEntry.createMany({ data: fixture });
    await prisma.mediaItem.createMany({ data: fixture.map(f => ({ id: f.id, fileEntryId: f.id, storageNodeId: node, name: f.name,
      relativePath: f.relativePath, mediaType: "image", mimeType: f.mimeType, size: BigInt(1), tags: [] })) });
  });
  afterAll(async () => {
    await prisma.mediaItem.deleteMany({ where: { storageNodeId: node } });
    await prisma.storageNode.deleteMany({ where: { id: node } }); await prisma.team.deleteMany({ where: { id: team } });
  });
  it("updates 99 survivors, preserves a concurrent tag edit, and does not resurrect the removed source", async () => {
    const query = prisma.mediaItem.findMany.bind(prisma.mediaItem);
    // Interpose only after the real page read. Both competing operations commit before the scan's write batch.
    const seam = vi.spyOn(prisma.mediaItem, "findMany").mockImplementationOnce((args) => query(args).then(async rows => {
      await prisma.$transaction([prisma.fileEntry.delete({ where: { id: fixture[0]!.id } }), prisma.mediaItem.delete({ where: { id: fixture[0]!.id } }),
        prisma.mediaItem.update({ where: { id: fixture[1]!.id }, data: { favorite: true, tags: ["keep"] } })]);
      return rows;
    }) as ReturnType<typeof query>);
    try {
      expect(await scanMediaFromFileEntries(undefined, { userId: node, roles: ["admin"], currentTeamId: team })).toMatchObject({ scanned: 100, updated: 99, upserted: 99, created: 0 });
      expect(await prisma.mediaItem.count({ where: { storageNodeId: node, size: BigInt(8) } })).toBe(99);
      expect(await prisma.mediaItem.findUnique({ where: { id: fixture[0]!.id } })).toBeNull();
      expect(await prisma.mediaItem.findUnique({ where: { id: fixture[1]!.id } })).toMatchObject({ favorite: true, tags: ["keep"] });
    } finally { seam.mockRestore(); }
  });
  it("does not insert or count a first media row after its source was hard-deleted (no orphan sweep)", async () => {
    const entry = await prisma.fileEntry.create({ data: { ...fixture[0]!, id: randomUUID(), relativePath: "grant/new.png" } });
    const query = prisma.mediaItem.findMany.bind(prisma.mediaItem);
    const seam = vi.spyOn(prisma.mediaItem, "findMany").mockImplementationOnce(args => query(args).then(async rows => {
      expect(rows).toEqual([]);
      await prisma.fileEntry.delete({ where: { id: entry.id } });
      return rows;
    }) as ReturnType<typeof query>);
    try {
      const result = emptyMediaScanResult();
      expect(await scanMediaPage({ cursor: { phase: "entries" }, result, target: { id: node, teamId: team },
        readable: { nodesWithoutGrants: [], grantRules: [{ storageNodeId: node, pathPrefix: "grant" }] } })).toEqual({ phase: "done" });
      expect(result).toMatchObject({ scanned: 1, created: 0, upserted: 0, removed: 0, byType: { image: 0, video: 0, audio: 0 } });
      expect(await prisma.mediaItem.count({ where: { fileEntryId: entry.id } })).toBe(0);
    } finally { seam.mockRestore(); }
  });
});
