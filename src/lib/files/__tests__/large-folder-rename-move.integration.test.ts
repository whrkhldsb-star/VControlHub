// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { executeMoveFile } from "../move-operation";
import { renameFileEntry } from "../rename-operation";

const form = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
};

/** A folder is renamed and moved however many entries it holds; only a path that would grow too long refuses it. */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("renaming and moving a large folder (PostgreSQL)", () => {
  const id = randomUUID();
  const nodeId = `big-${id}`;
  const session: SessionPayload = { userId: id, username: `big-${id}`, roles: ["admin"], currentTeamId: id, mustChangePassword: false };
  let root = "";
  let folderId = "";

  beforeEach(async () => {
    assertDisposableTestDatabase();
    root = await mkdtemp(join(tmpdir(), "vch-big-folder-"));
    await mkdir(join(root, "photos"));
    await writeFile(join(root, "photos", "0.jpg"), "picture");
    await prisma.team.create({ data: { id, name: `big-${id}`, slug: `big-${id}` } });
    const admin = await prisma.role.upsert({ where: { key: "admin" }, create: { key: "admin", name: "admin" }, update: {} });
    await prisma.user.create({ data: { id, username: `big-${id}`, passwordHash: "unused", mustChangePassword: false, currentTeamId: id, roles: { create: { roleId: admin.id } } } });
    await prisma.storageNode.create({ data: { id: nodeId, name: "big", basePath: root, driver: "LOCAL", teamId: id } });
    folderId = (await prisma.fileEntry.create({ data: { storageNodeId: nodeId, name: "photos", relativePath: "photos", entryType: "DIRECTORY" } })).id;
  }, 60_000);
  afterEach(async () => {
    await prisma.auditLog.deleteMany({ where: { actorId: id } });
    await prisma.fileEntry.deleteMany({ where: { storageNodeId: nodeId } });
    await prisma.storageNode.deleteMany({ where: { id: nodeId } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.team.deleteMany({ where: { id } });
    if (root) await rm(root, { recursive: true, force: true });
  }, 60_000);

  const countBelow = (prefix: string) => prisma.fileEntry.count({ where: { storageNodeId: nodeId, relativePath: { startsWith: `${prefix}/` } } });

  it("renames and then moves a folder of more than ten thousand entries, every row with it", async () => {
    await prisma.fileEntry.createMany({ data: Array.from({ length: 10_001 }, (_, index) => ({
      storageNodeId: nodeId, name: `${index}.jpg`, relativePath: `photos/${index}.jpg`, entryType: "FILE" as const, size: BigInt(7),
    })) });
    expect(await renameFileEntry(session, form({ fileEntryId: folderId, newName: "pictures" }), key => key)).toHaveProperty("success");
    expect(await countBelow("pictures")).toBe(10_001);
    await mkdir(join(root, "archive"));
    await prisma.fileEntry.create({ data: { storageNodeId: nodeId, name: "archive", relativePath: "archive", entryType: "DIRECTORY" } });

    expect(await executeMoveFile(session, form({ fileEntryId: folderId, targetDir: "archive" }), "en")).toHaveProperty("success");

    expect(await countBelow("archive/pictures")).toBe(10_001);
    expect(await readdir(join(root, "archive", "pictures"))).toEqual(["0.jpg"]);
  }, 120_000);

  it("refuses a new name under which a path below the folder would be longer than the index holds", async () => {
    // 6 + 7 × 251 + 236 bytes: 1,999 now, 2,009 under the new name.
    const deep = ["photos", ...Array.from({ length: 7 }, (_, index) => String(index).repeat(250)), "x".repeat(235)].join("/");
    await prisma.fileEntry.create({ data: { storageNodeId: nodeId, name: "x".repeat(235), relativePath: deep, entryType: "FILE", size: BigInt(1) } });

    const outcome = await renameFileEntry(session, form({ fileEntryId: folderId, newName: "photos-of-summer" }), key => key);

    expect(outcome).toHaveProperty("error");
    expect(await readdir(root)).toEqual(["photos"]);
    expect(await countBelow("photos")).toBe(1);
  }, 120_000);
});
