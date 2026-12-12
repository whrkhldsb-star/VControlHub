// @vitest-environment node
import { randomUUID, createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { getLockKeys } from "@/lib/concurrency/advisory-lock";
import { appendMediaUploadChunk, cleanupMediaUploadTempDir, getMediaUploadSession, readSessionTempDir } from "@/lib/upload/service";
import * as fileContent from "../file-content";
import { storagePathLockIds } from "../file-overwrite-lock";
import type { StorageMutationGuard } from "../mutation-lock";
import { completeStorageFileUpload, initStorageFileUpload } from "../resumable-upload";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("storage finalization PostgreSQL and filesystem", () => {
  const id = `storage-finalize-${randomUUID()}`;
  const sessions: string[] = [];
  let directory = "";
  let ready = false;
  const actor: SessionPayload = { userId: id, username: id, roles: ["admin"], permissions: ["storage:write"], currentTeamId: null, mustChangePassword: false };
  beforeAll(async () => {
    const database = new URL(process.env.DATABASE_URL!);
    if (!["localhost", "127.0.0.1", "[::1]"].includes(database.hostname) || !/audit|test|_ci/.test(database.pathname)) throw new Error("Storage integration requires an isolated loopback audit/test database");
    directory = await mkdtemp(path.join(tmpdir(), "vch-storage-finalize-"));
    await prisma.user.create({ data: { id, username: id, passwordHash: "not-a-login-hash" } });
    await prisma.storageNode.create({ data: { id, name: id, driver: "LOCAL", basePath: directory } });
    ready = true;
  });
  afterAll(async () => {
    for (const session of sessions) await cleanupMediaUploadTempDir(session);
    if (ready) {
      await prisma.storageNode.delete({ where: { id } });
      await prisma.user.delete({ where: { id } });
    }
    if (directory) await rm(directory, { recursive: true, force: true });
    await prisma.$disconnect();
  });
  async function upload(relativePath: string, refuseExisting = false) {
    const content = Buffer.alloc(262_147, 0x42);
    const view = await initStorageFileUpload({ userId: id, filename: "fixture.bin", mimeType: "application/octet-stream", totalSize: content.length, chunkSize: 131_072, storageNodeId: id, relativePath, session: actor, refuseExisting });
    sessions.push(view.id);
    for (let index = 0; index < view.totalChunks; index++) {
      const buffer = content.subarray(index * view.chunkSize, (index + 1) * view.chunkSize);
      await appendMediaUploadChunk({ sessionId: view.id, userId: id, teamId: actor.currentTeamId, index, size: buffer.length, buffer });
    }
    return { view, content };
  }

  it.each(["backing", "index"] as const)("refuses an existing %s object at init and on a restored create-only session", async source => {
    const relativePath = `occupied-${source}.bin`;
    const target = { storageNodeId: id, relativePath };
    const { view } = await upload(relativePath, true);
    if (source === "backing") await writeFile(path.join(directory, relativePath), "other bytes");
    else await prisma.fileEntry.create({ data: { ...target, entryType: "FILE", name: relativePath, size: BigInt(11) } });
    const refusal = { code: "CONFLICT", status: 409, details: { targetExists: true } };
    await expect(upload(relativePath, true)).rejects.toMatchObject(refusal);
    const restored = await getMediaUploadSession(view.id, id);
    expect(restored?.receivedChunks).toEqual([0, 1, 2]);
    await expect(completeStorageFileUpload({ sessionId: restored!.id, session: actor })).rejects.toMatchObject(refusal);
    expect(await prisma.mediaUploadSession.findUniqueOrThrow({ where: { id: view.id } }))
      .toMatchObject({ status: "FAILED", recoveryRequired: false, recoveryMetadata: { refuseExisting: true } });
    if (source === "backing") {
      expect(await readFile(path.join(directory, relativePath), "utf8")).toBe("other bytes");
      expect(await prisma.fileEntry.count({ where: target })).toBe(0);
    } else {
      expect(await prisma.fileEntry.findFirst({ where: target })).toMatchObject({ size: BigInt(11) });
      await expect(readFile(path.join(directory, relativePath))).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  async function loseMutationLock(relativePath: string, guard: StorageMutationGuard) {
    const keys = getLockKeys("storage-editable", storagePathLockIds(id, relativePath).resourceId);
    // Terminate only the backend holding this fixture's unique two-int path lock in this database.
    const stopped = await prisma.$queryRaw<{ terminated: boolean }[]>`
      SELECT pg_terminate_backend(pid) AS terminated FROM pg_locks
      WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND locktype = 'advisory' AND mode = 'ExclusiveLock' AND granted AND objsubid = 2
        AND classid::bigint = ${keys.k1} AND objid::bigint = ${keys.k2 >>> 0} AND pid <> pg_backend_pid()`;
    expect(stopped).toEqual([{ terminated: true }]);
    await vi.waitFor(() => expect(guard.signal.aborted).toBe(true));
    expect(guard.assertHeld).toThrow(guard.signal.reason);
  }

  it.each(["before", "after"] as const)("handles a real PostgreSQL lock disconnect %s publication", async when => {
    const relativePath = `disconnect-${when}.bin`;
    const { view, content } = await upload(relativePath, true);
    const complete = () => completeStorageFileUpload({ sessionId: view.id, session: actor });
    const write = fileContent.writeStorageFileFromLocalPath;
    let disconnected = false;
    const hook = vi.spyOn(fileContent, "writeStorageFileFromLocalPath").mockImplementationOnce(async (node, relative, source, options) => {
      const disconnect = async () => {
        await loseMutationLock(relative, options!.guard!);
        disconnected = true;
      };
      const result = await write(node, relative, source, {
        ...options,
        beforePublish: async () => {
          await options!.beforePublish!();
          if (when === "before") await disconnect();
        },
      });
      if (when === "after") await disconnect();
      return result;
    });
    try {
      await expect(complete()).rejects.toMatchObject(when === "before"
        ? { code: "CONFLICT", details: { reason: "storage-lock-lost" } }
        : { code: "UPLOAD_OUTCOME_UNKNOWN" });
      expect(disconnected).toBe(true);
    } finally {
      hook.mockRestore();
    }
    const row = await prisma.mediaUploadSession.findUniqueOrThrow({ where: { id: view.id } });
    expect(row.recoveryMetadata).toMatchObject({
      refuseExisting: true, storageTarget: { version: null }, chunkVersions: expect.any(Object),
      checksum: createHash("sha256").update(content).digest("hex"),
    });
    expect(await readSessionTempDir(view.id)).toHaveLength(3);
    expect(await prisma.fileEntry.count({ where: { storageNodeId: id, relativePath } })).toBe(0);
    if (when === "before") {
      expect(row).toMatchObject({ status: "UPLOADING", recoveryRequired: false, finalizationToken: null });
      expect(await readdir(directory)).not.toContain(relativePath);
      expect((await readdir(directory)).some(name => name.startsWith(".vch-upload-"))).toBe(false);
      expect((await complete()).session.status).toBe("COMPLETED");
    } else {
      expect(row).toMatchObject({ status: "FAILED", recoveryRequired: true });
      await expect(complete()).rejects.toMatchObject({ code: "UPLOAD_OUTCOME_UNKNOWN" });
    }
    expect((await readFile(path.join(directory, relativePath))).equals(content)).toBe(true);
  });
  it("commits a streamed file, checksum and completion in one metadata transaction", async () => {
    const { view, content } = await upload("docs/streamed.bin");
    const result = await completeStorageFileUpload({ sessionId: view.id, session: actor });
    expect(await readFile(path.join(directory, "docs/streamed.bin"))).toEqual(content);
    expect(result.session.status).toBe("COMPLETED");
    const checksum = createHash("sha256").update(content).digest("hex");
    expect(result.session.checksum).toBe(checksum);
    expect(await prisma.fileEntry.findFirst({ where: { storageNodeId: id, relativePath: "docs/streamed.bin" }, select: { size: true, checksumSha256: true } })).toEqual({ size: BigInt(content.length), checksumSha256: checksum });
  });
  it.each(["changed root", "new occupant"] as const)("preserves an unindexed file on finalization with a %s", async reason => {
    const relative = "reserved-" + randomUUID();
    const { view } = await upload(relative);
    const targetRoot = reason === "changed root" ? path.join(directory, "new-root") : directory;
    await mkdir(targetRoot, { recursive: true });
    await writeFile(path.join(targetRoot, relative), "independent");
    try {
      if (reason === "changed root") await prisma.storageNode.update({ where: { id }, data: { basePath: targetRoot } });
      await expect(completeStorageFileUpload({ sessionId: view.id, session: actor })).rejects.toMatchObject({ status: 409 });
      expect(await readFile(path.join(targetRoot, relative), "utf8")).toBe("independent");
      expect(await prisma.fileEntry.count({ where: { storageNodeId: id, relativePath: relative } })).toBe(0);
    } finally {
      await prisma.storageNode.update({ where: { id }, data: { basePath: directory } });
    }
  });
  it("allows only one finalizer when the same session is completed four times concurrently", async () => {
    const { view, content } = await upload("docs/concurrent.bin");
    const outcomes = await Promise.allSettled(Array.from({ length: 4 }, () => completeStorageFileUpload({ sessionId: view.id, session: actor })));
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(3);
    expect(await readFile(path.join(directory, "docs/concurrent.bin"))).toEqual(content);
    expect(await prisma.mediaUploadSession.findUnique({ where: { id: view.id }, select: { status: true } })).toEqual({ status: "COMPLETED" });
  });
});
