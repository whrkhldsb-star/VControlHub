// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db";
import { listFileEntries } from "@/lib/storage/service-entries";

import { countMediaItems, getMediaItem, getMediaNeighbors, listMediaItems, listMediaTags, listMediaTypeCounts, updateMediaTags } from "../service";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

/**
 * A customer account narrowed by a path grant could not play or preview a
 * file outside it, yet the media library listed its name, path and tags and
 * counted it. The library now shows what the account may read, as the
 * recycle bin does. Real PostgreSQL only.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("media library path grants", () => {
  const prefix = `media-grant-${randomUUID()}`;
  const ids: Record<string, string> = {};
  const narrowed = { userId: prefix, roles: [], currentTeamId: prefix, permissions: ["storage:read" as const, "media:manage" as const] };

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id: prefix, slug: prefix, name: prefix } });
    await prisma.user.create({ data: { id: prefix, username: prefix, passwordHash: "x", currentTeamId: prefix } });
    await prisma.storageNode.create({ data: { id: prefix, name: prefix, driver: "LOCAL", basePath: "/nonexistent-media-fixture", teamId: prefix } });
    await prisma.userStorageAccess.create({ data: { userId: prefix, storageNodeId: prefix, pathPrefix: "projectA", canRead: true } });
    for (const [key, relativePath, mediaType, tag] of [
      ["inside", "projectA/a.png", "image", "alpha"],
      ["nested", "projectA/sub/b.mp4", "video", "alpha"],
      ["outside", "projectB/c.png", "image", "secret"],
      ["sibling", "projectA2/d.png", "image", "secret"],
    ] as const) {
      // Linked to its file entry, as the scan writes every media row.
      const entry = await prisma.fileEntry.create({ data: { storageNodeId: prefix, name: relativePath.split("/").at(-1)!, relativePath, entryType: "FILE" } });
      const row = await prisma.mediaItem.create({
        data: { fileEntryId: entry.id, storageNodeId: prefix, name: relativePath.split("/").at(-1)!, relativePath, mimeType: mediaType === "image" ? "image/png" : "video/mp4", mediaType, tags: [tag] },
      });
      ids[key] = row.id;
    }
  });

  afterAll(async () => {
    await prisma.mediaItem.deleteMany({ where: { storageNodeId: prefix } });
    await prisma.fileEntry.deleteMany({ where: { storageNodeId: prefix } });
    await prisma.userStorageAccess.deleteMany({ where: { storageNodeId: prefix } });
    await prisma.storageNode.deleteMany({ where: { id: prefix } });
    await prisma.user.deleteMany({ where: { id: prefix } });
    await prisma.team.deleteMany({ where: { id: prefix } });
    await prisma.$disconnect();
  });

  it("returns empty file and media pages without a customer, even for a node manager", async () => {
    const session = { ...narrowed, currentTeamId: null, permissions: ["storage:manage-node" as const] };
    const entry = await prisma.fileEntry.create({ data: { name: "visible.png", relativePath: "visible.png", entryType: "FILE", storageNodeId: prefix } });
    try {
      const options = { cursor: entry.id, take: 1 };
      expect(await listFileEntries(prefix, options, { ...session, currentTeamId: prefix })).toHaveLength(1);
      expect(await listFileEntries(prefix, options, session)).toEqual([]);
      expect(await listMediaItems({ session })).toEqual([]);
      expect(await countMediaItems({ session })).toBe(0);
    } finally {
      await prisma.fileEntry.delete({ where: { id: entry.id } });
    }
  });

  it("lists, counts and tags only the granted paths", async () => {
    const listed = await listMediaItems({ session: narrowed });
    expect(listed.map((item) => item.relativePath).sort()).toEqual(["projectA/a.png", "projectA/sub/b.mp4"]);
    expect(await countMediaItems({ session: narrowed })).toBe(2);
    expect(await countMediaItems({ session: narrowed, q: "png" })).toBe(1);
    expect(await listMediaTypeCounts({ session: narrowed })).toEqual({ image: 1, video: 1, audio: 0 });
    expect((await listMediaTags(narrowed)).map((row) => row.tag)).toEqual(["alpha"]);
  });

  it("does not open, walk to or edit an item outside the grants", async () => {
    expect(await getMediaItem(ids.inside!, narrowed)).not.toBeNull();
    expect(await getMediaItem(ids.outside!, narrowed)).toBeNull();
    expect(await getMediaItem(ids.sibling!, narrowed)).toBeNull();
    const inside = await prisma.mediaItem.findUniqueOrThrow({ where: { id: ids.inside! } });
    const neighbours = await getMediaNeighbors(inside, { session: narrowed });
    expect([neighbours.previous?.id, neighbours.next?.id].filter(Boolean)).toEqual([ids.nested]);
    await expect(updateMediaTags({ id: ids.outside!, tags: ["mine"], session: narrowed })).rejects.toMatchObject({ status: 404 });
  });

  it("checks moved and individually recycled files against their live FileEntry for reads and mutations", async () => {
    const relativePath = "projectA/temp.png";
    const entry = await prisma.fileEntry.create({ data: { storageNodeId: prefix, name: "temp.png", relativePath, entryType: "FILE" } });
    const item = await prisma.mediaItem.create({ data: { fileEntryId: entry.id, storageNodeId: prefix, relativePath, name: "temp.png", mimeType: "image/png", mediaType: "image" } });
    try {
      await updateMediaTags({ id: item.id, tags: ["ok"], favorite: true, session: narrowed });
      await updateMediaTags({ id: item.id, tags: [], session: narrowed });
      await prisma.fileEntry.update({ where: { id: entry.id }, data: { relativePath: "projectB/temp.png" } });
      expect((await listMediaItems({ session: narrowed })).some(row => row.id === item.id)).toBe(false);
      await expect(updateMediaTags({ id: item.id, tags: ["stale"], session: narrowed })).rejects.toMatchObject({ status: 404 });
      expect(await getMediaItem(item.id, narrowed)).toBeNull();
      await prisma.fileEntry.update({ where: { id: entry.id }, data: { relativePath, isDeleted: true } });
      expect((await listMediaItems({ session: narrowed })).some(row => row.id === item.id)).toBe(false);
      expect((await prisma.mediaItem.findUniqueOrThrow({ where: { id: item.id } })).tags).toEqual([]);
    } finally {
      await prisma.mediaItem.delete({ where: { id: item.id } });
      await prisma.fileEntry.delete({ where: { id: entry.id } });
    }
  });

  it("still shows a whole node without grants, and everything to an administrator", async () => {
    await prisma.userStorageAccess.deleteMany({ where: { storageNodeId: prefix } });
    try {
      expect(await countMediaItems({ session: narrowed })).toBe(4);
    } finally {
      await prisma.userStorageAccess.create({ data: { userId: prefix, storageNodeId: prefix, pathPrefix: "projectA", canRead: true } });
    }
    expect(await countMediaItems({ session: { userId: prefix, roles: ["admin"], currentTeamId: null } })).toBeGreaterThanOrEqual(4);
  });

  it("hides a recycled folder's media across listing, counts, tags and playback", async () => {
    const relativePath = "projectA/sub";
    const folder = await prisma.fileEntry.create({
      data: { name: "sub", relativePath, entryType: "DIRECTORY", isDeleted: true, storageNodeId: prefix },
    });
    try {
      expect((await listMediaItems({ session: narrowed })).map(item => item.id)).toEqual([ids.inside]);
      expect(await countMediaItems({ session: narrowed })).toBe(1);
      expect(await listMediaTypeCounts({ session: narrowed })).toEqual({ image: 1, audio: 0, video: 0 });
      expect(await listMediaTags(narrowed)).toEqual([{ tag: "alpha", count: 1 }]);
      expect(await getMediaItem(ids.nested!, narrowed, { includeCredentials: true })).toBeNull();
    } finally {
      await prisma.fileEntry.delete({ where: { id: folder.id } });
    }
  });
});
