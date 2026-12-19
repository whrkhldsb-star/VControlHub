// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { tryAcquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { FileOperationUncertainError, lockStorageOperation } from "@/lib/storage";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { moveFileWithPolicy } from "../move-with-policy";
import { copyFileEntry } from "../copy-operation";
import { executeDeleteFile } from "../delete-operation";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("overwrite move ownership", () => {
  const id = randomUUID();
  const session: SessionPayload = { userId: id, username: id, roles: ["admin"], currentTeamId: id, mustChangePassword: false };
  let root: string;
  beforeEach(async () => {
    assertDisposableTestDatabase();
    root = await mkdtemp(join(tmpdir(), "vch-replace-"));
    await mkdir(join(root, "source"));
    await mkdir(join(root, "dest/source"), { recursive: true });
    await writeFile(join(root, "source/item.txt"), "original");
    await writeFile(join(root, "dest/source/item.txt"), "old");
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await prisma.user.create({ data: { id, username: id, passwordHash: "unused" } });
    await prisma.storageNode.create({ data: { id, name: id, basePath: root, driver: "LOCAL", teamId: id } });
    await prisma.fileEntry.createMany({ data: [
      { id, storageNodeId: id, name: "source", relativePath: "source", entryType: "DIRECTORY" },
      { storageNodeId: id, name: "item.txt", relativePath: "source/item.txt", entryType: "FILE", size: BigInt(8) },
      { storageNodeId: id, name: "source", relativePath: "dest/source", entryType: "DIRECTORY" },
      { storageNodeId: id, name: "item.txt", relativePath: "dest/source/item.txt", entryType: "FILE", size: BigInt(3) },
    ] });
  });
  afterEach(async () => {
    await prisma.job.deleteMany({ where: { id } });
    await prisma.auditLog.deleteMany({ where: { actorId: id } });
    await prisma.storageNode.deleteMany({ where: { id } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.team.deleteMany({ where: { id } });
    if (root) await rm(root, { recursive: true, force: true });
  });
  const replace = (afterCopy: () => Promise<void>, signal?: AbortSignal) => moveFileWithPolicy({
    session, fileEntryId: id, targetDir: "dest", policy: "overwrite", locale: "en", lockWaitMs: 150, signal,
    async onProgress(done, total) { if (done === total) await afterCopy(); },
  });
  const liveSource = () => prisma.fileEntry.count({ where: { storageNodeId: id, relativePath: { startsWith: "source" }, isDeleted: false } });
  async function quotaAvailable() {
    const release = await tryAcquireAdvisoryLock("storage-quota", id);
    await release?.();
    return release !== null;
  }

  it.each([
    { acknowledged: true, lost: false },
    { acknowledged: true, lost: true },
    { acknowledged: false, lost: false },
    { acknowledged: false, lost: true },
  ])("recovers or reports a backup after MOVE (acknowledged=$acknowledged, lost=$lost)", async ({ acknowledged, lost }) => {
    const storage = await import("@/lib/storage");
    const stat = storage.statBackingObject;
    const rename = storage.moveBackingObject;
    const moveObject = vi.spyOn(storage, "moveBackingObject").mockImplementation(async input => {
      await rename(input);
      if (!input.newRelativePath.includes("/.vch-backup-")) return;
      if (lost) await rm(join(root, input.newRelativePath));
      if (!acknowledged) throw new Error("MOVE response lost");
    });
    const probe = vi.spyOn(storage, "statBackingObject").mockImplementation(async input => {
      if (acknowledged && input.relativePath.includes("/.vch-backup-")) return null;
      return stat(input);
    });
    try {
      const source = await prisma.fileEntry.findFirstOrThrow({ where: { storageNodeId: id, relativePath: "source/item.txt" } });
      const move = moveFileWithPolicy({
        session, fileEntryId: source.id, targetDir: "dest/source", policy: "overwrite", locale: "en",
      });
      if (lost) {
        await expect(move).rejects.toBeInstanceOf(FileOperationUncertainError);
      } else {
        expect(await move).toHaveProperty("error");
        expect(await readFile(join(root, "dest/source/item.txt"), "utf8")).toBe("old");
      }
      expect(await liveSource()).toBe(2);
    } finally {
      probe.mockRestore();
      moveObject.mockRestore();
    }
  });

  it("leaves an unindexed destination directory and its contents in place when moving a file", async () => {
    const target = join(root, "dest/source/item.txt");
    await rm(target);
    await mkdir(target);
    await writeFile(join(target, "keep.txt"), "unrelated");
    await prisma.fileEntry.deleteMany({ where: { storageNodeId: id, relativePath: "dest/source/item.txt" } });
    const source = await prisma.fileEntry.findFirstOrThrow({ where: { storageNodeId: id, relativePath: "source/item.txt" } });
    const result = await moveFileWithPolicy({
      session, fileEntryId: source.id, targetDir: "dest/source", policy: "overwrite", locale: "en",
    });
    expect(result).toHaveProperty("error");
    expect(result.needsReconcile).toBeUndefined();
    expect(await readFile(join(target, "keep.txt"), "utf8")).toBe("unrelated");
    expect(await liveSource()).toBe(2);
  });

  it("refuses a directory merge into a file even if the index still calls it a directory", async () => {
    await rm(join(root, "source/item.txt"));
    await rm(join(root, "dest/source"), { recursive: true });
    await writeFile(join(root, "dest/source"), "unrelated");
    await prisma.fileEntry.deleteMany({ where: { storageNodeId: id, entryType: "FILE" } });
    const result = await replace(async () => {});
    expect(result).toHaveProperty("error");
    expect(result.needsReconcile).toBeUndefined();
    expect(await readFile(join(root, "dest/source"), "utf8")).toBe("unrelated");
    expect(await liveSource()).toBe(1);
  });

  it("checks the queued delete's actual claim inside the recycle transaction", async () => {
    const claim = { id, workerId: "worker", attempts: 1 };
    await prisma.job.create({ data: {
      ...claim, attempts: 2, type: "storage.file-operation", title: "delete", payload: {},
      status: "RUNNING", leaseExpiresAt: new Date(Date.now() + 60_000),
    } });
    const form = new FormData();
    form.set("fileEntryId", id);
    const signal = new AbortController().signal;
    await expect(executeDeleteFile(session, form, "en", { attempt: { claim, signal } })).rejects.toBeInstanceOf(LeaseLostError);
    expect(await liveSource()).toBe(2);
    const current = { claim: { ...claim, attempts: 2 }, signal };
    expect(await executeDeleteFile(session, form, "en", { attempt: current })).toHaveProperty("success");
    expect(await liveSource()).toBe(0);
  });

  it.each(["before", "during"])("stops an ordinary move reclaimed %s the backing rename", async when => {
    const claim = { id, workerId: "worker", attempts: 1 };
    await prisma.job.create({ data: {
      ...claim, attempts: when === "before" ? 2 : 1, type: "storage.file-operation", title: "move", payload: {},
      status: "RUNNING", leaseExpiresAt: new Date(Date.now() + 60_000),
    } });
    const source = await prisma.fileEntry.findFirstOrThrow({ where: { storageNodeId: id, relativePath: "source/item.txt" } });
    const storage = await import("@/lib/storage");
    const rename = storage.moveBackingObject;
    const moved = vi.spyOn(storage, "moveBackingObject").mockImplementationOnce(async input => {
      await rename(input);
      await prisma.job.update({ where: { id }, data: { attempts: 2 } });
    });
    try {
      const move = moveFileWithPolicy({
        session, fileEntryId: source.id, targetDir: "dest", policy: "rename", locale: "en",
        claim, signal: new AbortController().signal,
      });
      await expect(move).rejects.toBeInstanceOf(LeaseLostError);
      expect(moved).toHaveBeenCalledTimes(when === "before" ? 0 : 2);
      expect(await liveSource()).toBe(2);
      expect(await readFile(join(root, "source/item.txt"), "utf8")).toBe("original");
      await expect(readFile(join(root, "dest/item.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      moved.mockRestore();
    }
  });

  it("preserves a newer index binding if it changed during a backing rename", async () => {
    const source = await prisma.fileEntry.findFirstOrThrow({ where: { storageNodeId: id, relativePath: "source/item.txt" } });
    const storage = await import("@/lib/storage");
    const rename = storage.moveBackingObject;
    const moved = vi.spyOn(storage, "moveBackingObject").mockImplementationOnce(async input => {
      await rename(input);
      await prisma.fileEntry.update({ where: { id: source.id }, data: { relativePath: "another.txt" } });
    });
    try {
      await expect(moveFileWithPolicy({
        session, fileEntryId: source.id, targetDir: "dest", locale: "en",
      })).rejects.toBeInstanceOf(FileOperationUncertainError);
      expect(moved).toHaveBeenCalledTimes(1);
      expect(await prisma.fileEntry.findUnique({ where: { id: source.id } })).toMatchObject({ relativePath: "another.txt" });
      expect(await readFile(join(root, "dest/item.txt"), "utf8")).toBe("original");
    } finally {
      moved.mockRestore();
    }
  });

  it.each(["staging", "publication"])("restores the old file if a copy loses its attempt during %s", async when => {
    const claim = { id, workerId: "worker", attempts: 1 };
    await prisma.job.create({ data: {
      ...claim, type: "storage.file-operation", title: "copy", payload: {},
      status: "RUNNING", leaseExpiresAt: new Date(Date.now() + 60_000),
    } });
    const source = await prisma.fileEntry.findFirstOrThrow({ where: { storageNodeId: id, relativePath: "source/item.txt" } });
    const reclaim = () => prisma.job.update({ where: { id }, data: { attempts: 2 } });
    const storage = await import("@/lib/storage");
    const stage = storage.copyStorageFile;
    const rename = storage.moveBackingObject;
    const staged = vi.spyOn(storage, "copyStorageFile").mockImplementationOnce(async (...args) => {
      const result = await stage(...args);
      if (when === "staging") await reclaim();
      return result;
    });
    const moved = vi.spyOn(storage, "moveBackingObject").mockImplementation(async input => {
      await rename(input);
      if (when === "publication" && input.oldRelativePath.includes("/.vch-copy-")) await reclaim();
    });
    try {
      await expect(copyFileEntry({
        session, fileEntryId: source.id, targetDir: "dest/source", policy: "overwrite",
        signal: new AbortController().signal, claim,
      })).rejects.toBeInstanceOf(LeaseLostError);
      if (when === "staging") expect(moved).not.toHaveBeenCalled();
      expect(await readFile(join(root, "dest/source/item.txt"), "utf8")).toBe("old");
      expect(await prisma.fileEntry.findFirst({ where: { storageNodeId: id, relativePath: "dest/source/item.txt" } })).toMatchObject({ size: BigInt(3) });
    } finally {
      staged.mockRestore();
      moved.mockRestore();
    }
  });

  it.each(["dest", "dest/source"])("keeps the published copy in %s if the index commit reply is lost", async targetDir => {
    const source = await prisma.fileEntry.findFirstOrThrow({ where: { storageNodeId: id, relativePath: "source/item.txt" } });
    const transaction = prisma.$transaction.bind(prisma);
    const commit = vi.spyOn(global.__appPrisma__!, "$transaction").mockImplementationOnce(async run => {
      await transaction(run);
      throw new Error("commit reply lost");
    });
    try {
      const result = await copyFileEntry({ session, fileEntryId: source.id, targetDir, policy: "overwrite" }).catch(error => error);
      const relativePath = targetDir + "/item.txt";
      expect(await prisma.fileEntry.findFirst({ where: { storageNodeId: id, relativePath } })).toMatchObject({ size: BigInt(8) });
      expect(await readFile(join(root, relativePath), "utf8")).toBe("original");
      expect(await liveSource()).toBe(2);
      expect(result).toBeInstanceOf(FileOperationUncertainError);
      if (targetDir === "dest/source") {
        const backup = (await readdir(join(root, targetDir))).find(name => name.startsWith(".vch-backup-"));
        expect(backup).toBeDefined();
        expect(await readFile(join(root, targetDir, backup!), "utf8")).toBe("old");
      }
    } finally {
      commit.mockRestore();
    }
  });

  it("keeps the source if the job is reclaimed between publication and recycling", async () => {
    const claim = { id, workerId: "worker", attempts: 1 };
    await prisma.job.create({ data: {
      ...claim, type: "storage.file-operation", title: "move", payload: {},
      status: "RUNNING", leaseExpiresAt: new Date(Date.now() + 60_000),
    } });
    const move = moveFileWithPolicy({
      session, fileEntryId: id, targetDir: "dest", policy: "overwrite", locale: "en",
      claim, signal: new AbortController().signal,
      async onProgress(done, total) {
        if (done === total) await prisma.job.update({ where: { id }, data: { attempts: 2 } });
      },
    });
    await expect(move).rejects.toBeInstanceOf(FileOperationUncertainError);
    expect(await liveSource()).toBe(2);
    expect(await readFile(join(root, "dest/source/item.txt"), "utf8")).toBe("original");
  });

  it("keeps both subtrees locked while merging and recycling the source", async () => {
    let unrelatedWriteAllowed = false;
    const result = await replace(async () => {
      unrelatedWriteAllowed = await quotaAvailable();
      for (const file of ["source/item.txt", "dest/source/item.txt"]) {
        const release = await lockStorageOperation(id, file, { waitMs: 30 });
        await release?.();
        expect(release).toBeNull();
      }
    });
    expect(result).toHaveProperty("success");
    expect(unrelatedWriteAllowed).toBe(true);
    expect(await liveSource()).toBe(0);
    expect(await readFile(join(root, "dest/source/item.txt"), "utf8")).toBe("original");
  });

  it("refuses an incomplete recycle batch before replacing any destination bytes", async () => {
    await writeFile(join(root, "source/unindexed.txt"), "unindexed");
    const result = await replace(async () => {});
    expect(result).toHaveProperty("error");
    expect(result.needsReconcile).toBeUndefined();
    expect(await liveSource()).toBe(2);
    expect(await readFile(join(root, "dest/source/item.txt"), "utf8")).toBe("old");
    await expect(readFile(join(root, "dest/source/unindexed.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("requires delete permission before replacing destination bytes", async () => {
    const result = await moveFileWithPolicy({
      session: { ...session, roles: [], permissions: ["storage:read", "storage:write"] },
      fileEntryId: id, targetDir: "dest", policy: "overwrite", locale: "en",
    });
    expect(result).toHaveProperty("error");
    expect(result.needsReconcile).toBeUndefined();
    expect(await liveSource()).toBe(2);
    expect(await readFile(join(root, "dest/source/item.txt"), "utf8")).toBe("old");
  });

  it("rechecks quota before publication if a grant appeared while waiting for the move lock", async () => {
    const storage = await import("@/lib/storage");
    const acquire = storage.lockStorageMove;
    const lock = vi.spyOn(storage, "lockStorageMove").mockImplementationOnce(async (...args) => {
      await prisma.userStorageAccess.create({ data: {
        userId: id, storageNodeId: id, pathPrefix: "", quotaBytes: BigInt(15),
        canRead: true, canWrite: true, canDelete: true,
      } });
      return acquire(...args);
    });
    const limited: SessionPayload = { ...session, roles: [], permissions: ["storage:read", "storage:write", "storage:delete"] };
    const move = () => moveFileWithPolicy({
      session: limited, fileEntryId: id, targetDir: "dest", policy: "overwrite", locale: "en", lockWaitMs: 150,
    });
    try {
      expect(await move()).toMatchObject({ busy: true });
      const retry = await move();
      expect(retry.busy).toBeUndefined();
      expect(retry).toHaveProperty("error");
      expect(await liveSource()).toBe(2);
      expect(await readFile(join(root, "dest/source/item.txt"), "utf8")).toBe("old");
    } finally {
      lock.mockRestore();
    }
  });

  it.each([
    { prefix: "dest", bytes: 8, allowed: true },
    { prefix: "dest", bytes: 7, allowed: false },
    { prefix: "", bytes: 16, allowed: true },
    { prefix: "", bytes: 15, allowed: false },
  ])("charges only the replacement delta and keeps recycled bytes under '$prefix' at $bytes", async ({ prefix, bytes, allowed }) => {
    const limited: SessionPayload = {
      ...session, roles: [], permissions: ["storage:read", "storage:write", "storage:delete"],
    };
    const grant = { userId: id, storageNodeId: id, canRead: true, canWrite: true, canDelete: true };
    await prisma.userStorageAccess.createMany({ data: [
      { ...grant, pathPrefix: prefix, quotaBytes: BigInt(bytes) },
      ...(prefix ? [{ ...grant, pathPrefix: "source" }] : []),
    ] });
    let serialized = false;
    const result = await moveFileWithPolicy({
      session: limited, fileEntryId: id, targetDir: "dest", policy: "overwrite", locale: "en",
      async onProgress(done, total) {
        if (done === total) serialized = !await quotaAvailable();
      },
    });
    expect(result).toHaveProperty(allowed ? "success" : "error");
    expect(serialized).toBe(allowed);
    expect(await quotaAvailable()).toBe(true);
    expect(await liveSource()).toBe(allowed ? 0 : 2);
    expect(await readFile(join(root, "dest/source/item.txt"), "utf8")).toBe(allowed ? "original" : "old");
  });

  it("does not follow a file id to another path after replacement", async () => {
    const source = await prisma.fileEntry.findUniqueOrThrow({
      where: { storageNodeId_relativePath: { storageNodeId: id, relativePath: "source/item.txt" } },
    });
    const result = await moveFileWithPolicy({
      session, fileEntryId: source.id, targetDir: "dest/source", policy: "overwrite", locale: "en",
      async onProgress() {
        await prisma.fileEntry.update({ where: { id: source.id }, data: { relativePath: "other.txt" } });
      },
    });
    expect(result).toMatchObject({ needsReconcile: true });
    expect(await prisma.fileEntry.findUnique({ where: { id: source.id } })).toMatchObject({
      relativePath: "other.txt", isDeleted: false,
    });
    expect(await readFile(join(root, "dest/source/item.txt"), "utf8")).toBe("original");
  });

  it.each(["edited", "added", "reindexed", "cancelled"])("retains the source if %s before recycling", async change => {
    const controller = new AbortController();
    const result = await replace(async () => {
      if (change === "edited") await writeFile(join(root, "source/item.txt"), "changed externally");
      if (change === "added") await writeFile(join(root, "source/new.txt"), "new");
      if (change === "reindexed") await prisma.fileEntry.updateMany({
        where: { storageNodeId: id, relativePath: "source/item.txt" }, data: { updatedAt: new Date(1) },
      });
      if (change === "cancelled") controller.abort();
    }, controller.signal);
    expect(result).toMatchObject({ needsReconcile: true });
    expect(await liveSource()).toBe(2);
    expect(await readFile(join(root, "dest/source/item.txt"), "utf8")).toBe("original");
  });
});
