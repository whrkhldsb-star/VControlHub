// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db";

import { countMediaItems, listMediaTags, listMediaPage, getMediaNeighbors, listMediaItems, mediaListFiltersFromHref } from "../service";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

/**
 * 450 media items of one customer, all sharing one updatedAt (a scan writes
 * them in one batch). Paging must visit every item exactly once, and the
 * totals must count the database, not the loaded page. Real PostgreSQL only.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("media library pagination", () => {
  const prefix = `media-page-${randomUUID()}`;
  const session = { userId: prefix, roles: ["operator" as const], currentTeamId: prefix };

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id: prefix, slug: prefix, name: prefix } });
    await prisma.storageNode.create({ data: { id: prefix, name: prefix, driver: "LOCAL", basePath: "/nonexistent-media-fixture", teamId: prefix } });
    // Every media row is linked to its file entry, as the scan writes it.
    await prisma.fileEntry.createMany({
      data: Array.from({ length: 450 }, (_, index) => ({
        id: `${prefix}-v${index}`, storageNodeId: prefix, name: `clip-${index}.mp4`, relativePath: `videos/clip-${index}.mp4`, entryType: "FILE" as const,
      })),
    });
    await prisma.mediaItem.createMany({
      data: Array.from({ length: 450 }, (_, index) => ({
        fileEntryId: `${prefix}-v${index}`,
        storageNodeId: prefix,
        name: `clip-${index}.mp4`,
        relativePath: `videos/clip-${index}.mp4`,
        mimeType: "video/mp4",
        mediaType: "video",
        favorite: index % 10 === 0,
      })),
    });
    await prisma.mediaItem.updateMany({ where: { storageNodeId: prefix }, data: { updatedAt: new Date("2026-10-01T00:00:00Z") } });
  });

  afterAll(async () => {
    await prisma.mediaItem.deleteMany({ where: { storageNodeId: prefix } });
    await prisma.fileEntry.deleteMany({ where: { storageNodeId: prefix } });
    await prisma.storageNode.deleteMany({ where: { id: prefix } });
    await prisma.team.deleteMany({ where: { id: prefix } });
    await prisma.$disconnect();
  });

  it("counts all visible tag uses before ranking and clamps a page after removals", async () => {
    const marker = "tag-pagination";
    await prisma.fileEntry.createMany({ data: Array.from({ length: 1101 }, (_, i) => ({
      id: `${prefix}-t${i}`, storageNodeId: prefix, relativePath: marker + "/" + i, name: marker, entryType: "FILE" as const,
    })) });
    await prisma.mediaItem.createMany({ data: Array.from({ length: 1101 }, (_, i) => ({
      fileEntryId: `${prefix}-t${i}`, storageNodeId: prefix, relativePath: marker + "/" + i, name: marker, mimeType: "image/png", mediaType: "image",
      tags: [i < 550 ? "first" : "second"], favorite: i < 101,
    })) });
    const filters = { session, q: marker, favorite: true, page: 2, pageSize: 100 };
    try {
      expect((await listMediaTags(session)).slice(0, 2)).toEqual([{ tag: "second", count: 551 }, { tag: "first", count: 550 }]);
      expect(await listMediaPage(filters)).toMatchObject({ page: 2, total: 101 });
      await prisma.mediaItem.deleteMany({ where: { storageNodeId: prefix, relativePath: { in: [marker + "/0", marker + "/1"] } } });
      const result = await listMediaPage(filters);
      expect(result).toMatchObject({ total: 99, page: 1 });
      expect(result.media).toHaveLength(99);
      expect(Object.keys(result.media[0]!.storageNode).sort()).toEqual(["driver", "id", "name", "server"]);
    } finally {
      await prisma.mediaItem.deleteMany({ where: { storageNodeId: prefix, name: marker } });
      await prisma.fileEntry.deleteMany({ where: { storageNodeId: prefix, name: marker } });
    }
  });

  it("visits every item exactly once across pages despite identical timestamps", async () => {
    expect(await countMediaItems({ session })).toBe(450);
    const seen: string[] = [];
    for (let page = 1; page <= 5; page += 1) {
      const items = await listMediaItems({ session, page, pageSize: 100 });
      seen.push(...items.map((item) => item.id));
    }
    expect(seen).toHaveLength(450);
    expect(new Set(seen).size).toBe(450);
  });

  it("counts favourites and filtered matches in the database", async () => {
    expect(await countMediaItems({ session, favorite: true })).toBe(45);
    expect(await countMediaItems({ session, q: "clip-44" })).toBe(11); // clip-44, clip-440…449
    expect(await countMediaItems({ session: { ...session, currentTeamId: `${prefix}-other` } })).toBe(0);
  });

  it("walks previous/next through every item in list order, across page boundaries", async () => {
    const listed: Array<{ id: string; favorite: boolean; updatedAt: Date }> = [];
    for (let page = 1; page <= 5; page += 1) listed.push(...(await listMediaItems({ session, page, pageSize: 100 })));
    const byId = new Map(listed.map((item) => [item.id, item]));

    const walked = [listed[0]!.id];
    for (let current = listed[0]!; ; ) {
      const { next } = await getMediaNeighbors(current, { session });
      if (!next) break;
      walked.push(next.id);
      current = byId.get(next.id)!;
    }
    expect(walked).toEqual(listed.map((item) => item.id));

    // Item 101 opened from page 2: its neighbours are the last of page 1 and item 102.
    const neighbours = await getMediaNeighbors(listed[100]!, { session });
    expect(neighbours.previous?.id).toBe(listed[99]!.id);
    expect(neighbours.next?.id).toBe(listed[101]!.id);
    expect((await getMediaNeighbors(listed[0]!, { session })).previous).toBeNull();
    expect((await getMediaNeighbors(listed[449]!, { session })).next).toBeNull();
    // One request after another for each of the 450 items.
  }, 90_000);

  it("navigates within the filters of the list the item was opened from", async () => {
    const filters = mediaListFiltersFromHref("/media?type=video&q=clip-44&page=1");
    expect(filters).toEqual({ mediaType: "video", q: "clip-44", favorite: undefined, tag: undefined });
    const listed = await listMediaItems({ ...filters, session });
    expect(listed).toHaveLength(11);
    for (let index = 0; index < listed.length; index += 1) {
      const { previous, next } = await getMediaNeighbors(listed[index]!, { ...filters, session });
      expect(previous?.id ?? null).toBe(listed[index - 1]?.id ?? null);
      expect(next?.id ?? null).toBe(listed[index + 1]?.id ?? null);
    }
  });
});
