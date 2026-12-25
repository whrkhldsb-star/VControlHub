// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { createStorageFolder } from "../create-folder";
import { executeDeleteFile } from "../delete-operation";
import { cancelFileOperation, enqueueFileOperation, listFileOperations } from "../operation-requests";
import { permanentlyDeleteEntry, restoreRecycledEntry } from "../recycle-operations";
import { renameFileEntry } from "../rename-operation";

/**
 * What an administrator does to a customer's files in the view of all customers is recorded under that customer, as
 * a move or a copy already was: the account has no customer of its own there.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("what file operations record on a customer's node (PostgreSQL)", () => {
  const id = randomUUID();
  const nodeId = `aud-${id}`;
  const session: SessionPayload = { userId: id, username: `aud-${id}`, roles: ["admin"], currentTeamId: null, mustChangePassword: false };
  let root = "";

  beforeAll(async () => {
    assertDisposableTestDatabase();
    root = await mkdtemp(join(tmpdir(), "vch-audit-node-"));
    await writeFile(join(root, "report.txt"), "report");
    await prisma.team.create({ data: { id, name: `aud-${id}`, slug: `aud-${id}` } });
    const admin = await prisma.role.upsert({ where: { key: "admin" }, create: { key: "admin", name: "admin" }, update: {} });
    await prisma.user.create({ data: { id, username: `aud-${id}`, passwordHash: "unused", mustChangePassword: false, roles: { create: { roleId: admin.id } } } });
    await prisma.storageNode.create({ data: { id: nodeId, name: "audited", basePath: root, driver: "LOCAL", teamId: id } });
    await prisma.fileEntry.create({ data: { storageNodeId: nodeId, name: "report.txt", relativePath: "report.txt", entryType: "FILE", size: BigInt(6) } });
  }, 60_000);
  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { actorId: id } });
    await prisma.fileEntry.deleteMany({ where: { storageNodeId: nodeId } });
    await prisma.storageNode.deleteMany({ where: { id: nodeId } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.team.deleteMany({ where: { id } });
    if (root) await rm(root, { recursive: true, force: true });
  }, 60_000);

  it("records a new folder, a rename, a delete, a restore and a purge under the node's customer", async () => {
    const t = (key: string) => key;
    expect(await createStorageFolder(session, { storageNodeId: nodeId, folderName: "drafts" }, t)).toHaveProperty("success");
    const file = await prisma.fileEntry.findFirstOrThrow({ where: { storageNodeId: nodeId, relativePath: "report.txt" } });
    expect(await renameFileEntry(session, { fileEntryId: file.id, newName: "final.txt" }, t)).toHaveProperty("success");
    expect(await executeDeleteFile(session, { fileEntryId: file.id }, "en")).toHaveProperty("success");
    const recycled = () => prisma.fileEntry.findUniqueOrThrow({ where: { id: file.id } });
    const binned = await recycled();
    expect(await restoreRecycledEntry(session, { fileEntryId: file.id, deleteBatchId: binned.deleteBatchId, deletedAt: binned.updatedAt.toISOString() }, t)).toHaveProperty("success");
    expect(await executeDeleteFile(session, { fileEntryId: file.id }, "en")).toHaveProperty("success");
    const again = await recycled();
    expect(await permanentlyDeleteEntry(session, { fileEntryId: file.id, deleteBatchId: again.deleteBatchId, deletedAt: again.updatedAt.toISOString() }, t)).toHaveProperty("success");

    const records = await prisma.auditLog.findMany({ where: { actorId: id }, select: { action: true, teamId: true } });
    expect(new Set(records.map(record => record.action))).toEqual(new Set([
      "storage.folder.create", "storage.file_rename", "storage.file_delete", "storage.file_restore", "storage.file_permanent_delete",
    ]));
    expect(records.every(record => record.teamId === id)).toBe(true);
  }, 120_000);

  it("queues a job under the customer whose files it touches, so that it leaves with that customer", async () => {
    const entry = await prisma.fileEntry.create({ data: { storageNodeId: nodeId, name: "queued.txt", relativePath: "queued.txt", entryType: "FILE", size: BigInt(6) } });
    const request = { requestId: randomUUID(), action: "delete" as const, fileEntryIds: [entry.id], targetDir: ".", policy: "rename" as const };
    const job = await enqueueFileOperation(session, request, "en");
    expect(await enqueueFileOperation(session, request, "en")).toEqual(job);
    expect((await prisma.job.findUniqueOrThrow({ where: { id: job.id } })).teamId).toBe(id);
    const listed = async () => (await listFileOperations(session)).jobs.map(row => row.id);
    expect(await listed()).toContain(job.id);
    await prisma.team.update({ where: { id }, data: { deletedAt: new Date() } });
    try {
      expect(await listed()).not.toContain(job.id);
      await expect(cancelFileOperation(session, job.id)).rejects.toMatchObject({ status: 404 });
    } finally {
      await prisma.team.update({ where: { id }, data: { deletedAt: null } });
    }
    expect(await cancelFileOperation(session, job.id)).toEqual({ requested: true });
    await prisma.job.delete({ where: { id: job.id } });
  }, 60_000);

  it("gives a renamed file the type of its new name, as a listing would", async () => {
    await writeFile(join(root, "clip.dat"), "clip");
    const clip = await prisma.fileEntry.create({ data: { storageNodeId: nodeId, name: "clip.dat", relativePath: "clip.dat", entryType: "FILE", size: BigInt(4), mimeType: null } });

    expect(await renameFileEntry(session, { fileEntryId: clip.id, newName: "clip.mov" }, key => key)).toHaveProperty("success");

    expect((await prisma.fileEntry.findUniqueOrThrow({ where: { id: clip.id } })).mimeType).toBe("video/quicktime");
  }, 60_000);
});
