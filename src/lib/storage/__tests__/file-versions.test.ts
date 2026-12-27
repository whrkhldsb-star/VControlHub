import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";

const session = {
  userId: "u1", username: "u1", roles: [], permissions: ["storage:read", "storage:write"],
  currentTeamId: "team", mustChangePassword: false,
} satisfies SessionPayload;

const store = {
  entries: new Map<string, any>(),
  versions: new Map<string, any>(),
  seq: 0,
};

function resetStore() {
  store.entries.clear();
  store.versions.clear();
  store.seq = 0;
}

const { assertAccessMock, readBufferMock, writeBufferMock, statMock, fileLockEvents } = vi.hoisted(() => ({
  fileLockEvents: [] as string[],
  assertAccessMock: vi.fn(),
  readBufferMock: vi.fn(),
  writeBufferMock: vi.fn(),
  statMock: vi.fn(),
}));

vi.mock("@/lib/storage/access-control", async (original) => ({
  ...await original<typeof import("@/lib/storage/access-control")>(),
  assertStorageAccess: assertAccessMock,
  lockStorageWriteAccess: vi.fn(async (input: { storageNodeId: string; relativePath: string }) => {
    const { lockStorageFileOverwrite } = await import("@/lib/storage/file-overwrite-lock");
    const release = await lockStorageFileOverwrite(input.storageNodeId, input.relativePath);
    const decision = await assertAccessMock(input);
    if (!decision?.allowed) {
      await release();
      return decision;
    }
    return { assertHeld: vi.fn(), signal: new AbortController().signal, ...decision, releaseQuotaGuard: release };
  }),
  releaseStorageQuotaGuard: vi.fn(async (decision?: { releaseQuotaGuard?: () => Promise<void> }) => {
    await decision?.releaseQuotaGuard?.();
  }),
}));

vi.mock("@/lib/storage/file-content", async original => ({
  ...await original<typeof import("../file-content")>(),
  readStorageFileBuffer: readBufferMock,
  writeStorageFileBuffer: writeBufferMock,
}));

vi.mock("@/lib/storage/file-overwrite-lock", () => ({
  lockStorageFileOverwrite: vi.fn(async (nodeId: string, relativePath: string) => {
    fileLockEvents.push(`lock ${nodeId}:${relativePath}`);
    return async () => { fileLockEvents.push("unlock"); };
  }),
}));

vi.mock("@/lib/storage/fs-backend", () => ({
  statBackingObject: statMock,
}));

vi.mock("@/lib/logging", () => ({
  logError: vi.fn(),
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

vi.mock("@/lib/db", () => ({
  isUniqueViolation: (error: unknown) => (error as { code?: string })?.code === "P2002",
  prisma: {
    storageNode: { findMany: vi.fn(async () => [store.entries.get("fe_1").storageNode]) },
    userStorageAccess: { findMany: vi.fn(async () => []) },
    fileEntry: {
      findFirst: vi.fn(async ({ where }) => [...store.entries.values()].find(row =>
        row.storageNodeId === where.storageNodeId && row.isDeleted && where.relativePath.in.includes(row.relativePath)) ?? null),
      findUnique: vi.fn(async ({ where }: any) => store.entries.get(where.id) ?? null),
      update: vi.fn(async ({ where, data }: any) => {
        const row = store.entries.get(where.id);
        if (!row) return null;
        Object.assign(row, data);
        return row;
      }),
    },
    fileVersion: {
      findFirst: vi.fn(async ({ where, orderBy }: any) => {
        const rows = [...store.versions.values()].filter((v) => {
          if (where.fileEntryId && v.fileEntryId !== where.fileEntryId) return false;
          if (where.id && v.id !== where.id) return false;
          return true;
        });
        if (orderBy?.versionNumber === "desc") {
          rows.sort((a, b) => b.versionNumber - a.versionNumber);
        }
        return rows[0] ?? null;
      }),
      findMany: vi.fn(async ({ where, orderBy, take, skip }: any) => {
        let rows = [...store.versions.values()].filter(
          (v) => v.fileEntryId === where.fileEntryId,
        );
        if (orderBy?.versionNumber === "desc") {
          rows.sort((a, b) => b.versionNumber - a.versionNumber);
        }
        if (typeof skip === "number") rows = rows.slice(skip);
        if (typeof take === "number") rows = rows.slice(0, take);
        return rows.map((r) => ({
          ...r,
          createdBy: r.createdBy ?? null,
        }));
      }),
      create: vi.fn(async ({ data, include }: any) => {
        // (fileEntryId, versionNumber) is unique, as in the schema.
        if ([...store.versions.values()].some((v) => v.fileEntryId === data.fileEntryId && v.versionNumber === data.versionNumber)) {
          throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
        }
        store.seq += 1;
        const row = {
          id: `ver_${store.seq}`,
          createdAt: new Date("2026-07-15T12:00:00Z"),
          createdBy: include?.createdBy ? { username: "Admin", email: "a@b.c" } : null,
          ...data,
        };
        store.versions.set(row.id, row);
        return row;
      }),
      delete: vi.fn(async ({ where }: any) => {
        store.versions.delete(where.id);
      }),
    },
  },
}));

describe("file-versions service", () => {
  let tmpDir: string;

  beforeEach(async () => {
    resetStore();
    vi.resetModules();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "fv-"));
    process.env.FILE_VERSION_DIR = tmpDir;
    process.env.FILE_VERSION_KEEP = "2";
    process.env.FILE_VERSION_MAX_BYTES = String(1024 * 1024);
    assertAccessMock.mockResolvedValue({ allowed: true });
    statMock.mockReset();
    statMock.mockResolvedValue({ size: 16, lastModifiedMs: 1_000 });
    store.entries.set("fe_1", {
      id: "fe_1",
      name: "notes.txt",
      entryType: "FILE",
      mimeType: "text/plain",
      relativePath: "docs/notes.txt",
      storageNodeId: "node_1",
      isDeleted: false,
      updatedAt: new Date(),
      storageNode: {
        id: "node_1",
        name: "local",
        driver: "LOCAL",
        basePath: tmpDir,
      },
    });
    readBufferMock.mockResolvedValue(Buffer.from("hello v1"));
    writeBufferMock.mockResolvedValue(path.join(tmpDir, "docs/notes.txt"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("denies version history under a recycled parent despite an active leaf", async () => {
    const entry = store.entries.get("fe_1");
    entry.relativePath = "trash/child.txt";
    store.entries.set("parent", { storageNodeId: entry.storageNodeId, relativePath: "trash", isDeleted: true });
    const { listFileVersions } = await import("../file-versions");
    await expect(listFileVersions({ fileEntryId: "fe_1", session })).rejects.toMatchObject({ status: 404 });
  });

  it.each([{ storageNodeId: "other" }, { relativePath: "" }, { relativePath: "." }, { relativePath: "../file" }])(
    "excludes a snapshot outside the readable files before applying the list limit (%j)", async location => {
      const mod = await import("../file-versions");
      const first = await mod.snapshotFileVersionBeforeOverwrite({ fileEntryId: "fe_1", reason: "UPLOAD" });
      const second = await mod.snapshotFileVersionBeforeOverwrite({ fileEntryId: "fe_1", reason: "EDIT" });
      Object.assign(store.versions.get(second!.id), location);
      const input = { fileEntryId: "fe_1", session, versionId: second!.id };
      expect(await mod.listFileVersions({ ...input, limit: 1 })).toMatchObject([
        { id: first!.id, note: null, createdByUserId: null },
      ]);
      await expect(mod.getFileVersionForDownload(input)).rejects.toMatchObject({ status: 404 });
      await expect(mod.restoreFileVersion(input)).rejects.toMatchObject({ status: 404 });
      expect(writeBufferMock).not.toHaveBeenCalled();
    },
  );

  it("snapshots current body before overwrite and retains only latest N", async () => {
    const mod = await import("@/lib/storage/file-versions");
    const a = await mod.snapshotFileVersionBeforeOverwrite({
      fileEntryId: "fe_1",
      userId: "u1",
      reason: "UPLOAD",
    });
    expect(a?.versionNumber).toBe(1);
    expect(a?.checksumSha256).toHaveLength(64);
    const rows1 = await mod.listFileVersions({
      fileEntryId: "fe_1",
      session,
    });
    expect(rows1).toHaveLength(1);
    const { prisma } = await import("@/lib/db");
    expect(prisma.fileVersion.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ take: 200 }));

    readBufferMock.mockResolvedValue(Buffer.from("hello v2"));
    await mod.snapshotFileVersionBeforeOverwrite({
      fileEntryId: "fe_1",
      userId: "u1",
      reason: "EDIT",
    });
    readBufferMock.mockResolvedValue(Buffer.from("hello v3"));
    await mod.snapshotFileVersionBeforeOverwrite({
      fileEntryId: "fe_1",
      userId: "u1",
      reason: "EDIT",
    });

    const rows = await mod.listFileVersions({
      fileEntryId: "fe_1",
      session,
    });
    // keep=2
    expect(rows).toHaveLength(2);
    expect(rows[0]!.versionNumber).toBe(3);
    expect(rows[1]!.versionNumber).toBe(2);
  });

  it("lets the save go on when the history directory cannot be written", async () => {
    // A directory the service cannot create things in (EACCES on a fresh install, a full disk) used to throw out
    // of the snapshot and fail the edit or upload that asked for it with a 500.
    const blocker = path.join(tmpDir, "history-is-a-file");
    await fs.writeFile(blocker, "not a directory");
    process.env.FILE_VERSION_DIR = path.join(blocker, "file-versions");
    vi.resetModules();
    const mod = await import("@/lib/storage/file-versions");
    await expect(mod.snapshotFileVersionBeforeOverwrite({ fileEntryId: "fe_1", userId: "u1", reason: "EDIT" })).resolves.toBeNull();
  });

  it("two concurrent snapshots of the same content each keep their own blob", async () => {
    // Both took version 1 and wrote the same path; the one that lost the
    // version race deleted that path, under the winner's row.
    const mod = await import("@/lib/storage/file-versions");
    const [a, b] = await Promise.all([
      mod.snapshotFileVersionBeforeOverwrite({ fileEntryId: "fe_1", userId: "u1", reason: "EDIT" }),
      mod.snapshotFileVersionBeforeOverwrite({ fileEntryId: "fe_1", userId: "u1", reason: "EDIT" }),
    ]);
    expect([a?.versionNumber, b?.versionNumber].sort()).toEqual([1, 2]);
    const rows = [...store.versions.values()];
    expect(new Set(rows.map((row) => row.blobRelativePath)).size).toBe(2);
    for (const row of rows) {
      await expect(fs.readFile(path.join(tmpDir, row.blobRelativePath))).resolves.toEqual(Buffer.from("hello v1"));
    }
  });

  it("restores a version and writes storage + creates restore point", async () => {
    const mod = await import("@/lib/storage/file-versions");
    const snap = await mod.snapshotFileVersionBeforeOverwrite({
      fileEntryId: "fe_1",
      userId: "u1",
      reason: "MANUAL",
    });
    expect(snap).not.toBeNull();

    // current body differs
    readBufferMock.mockResolvedValue(Buffer.from("current body"));
    // restore reads blob from disk written by snapshot
    const result = await mod.restoreFileVersion({
      fileEntryId: "fe_1",
      versionId: snap!.id,
      session,
    });
    expect(result.restored.versionNumber).toBe(1);
    expect(writeBufferMock).toHaveBeenCalled();
    // restore point for current body should exist when read succeeded
    expect(result.newRestorePoint?.reason).toBe("RESTORE_POINT");
  });

  it("holds the editor's per-file lock from the restore point to the index update", async () => {
    // An editor save in between succeeded, then was overwritten by the
    // restore, and the restore point (taken before it) did not hold it.
    const mod = await import("@/lib/storage/file-versions");
    const snap = await mod.snapshotFileVersionBeforeOverwrite({ fileEntryId: "fe_1", userId: "u1", reason: "MANUAL" });
    readBufferMock.mockResolvedValue(Buffer.from("current body"));
    fileLockEvents.length = 0;
    readBufferMock.mockImplementation(async () => { fileLockEvents.push("snapshot read"); return Buffer.from("current body"); });
    writeBufferMock.mockImplementation(async () => { fileLockEvents.push("write"); });
    const updatedAt = store.entries.get("fe_1").updatedAt;
    await mod.restoreFileVersion({ fileEntryId: "fe_1", versionId: snap!.id, session: { userId: "u1", username: "u1", roles: ["admin"], currentTeamId: null, mustChangePassword: false } });
    const entry = store.entries.get("fe_1");
    const { prisma } = await import("@/lib/db");
    expect(prisma.fileEntry.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "fe_1", storageNodeId: entry.storageNodeId, relativePath: entry.relativePath, isDeleted: false, updatedAt, storageNode: { team: { isNot: { deletedAt: { not: null } } } } },
    }));
    expect(fileLockEvents).toEqual([`lock ${entry.storageNodeId}:${entry.relativePath}`, "snapshot read", "write", "unlock"]);
  });

  it.each(["before", "after"])("retains version evidence if the lock is lost %s restore publication", async when => {
    const mod = await import("@/lib/storage/file-versions");
    const { prisma } = await import("@/lib/db");
    const snap = await mod.snapshotFileVersionBeforeOverwrite({ fileEntryId: "fe_1", reason: "MANUAL" });
    const loss = new AbortController();
    const refused = new Error("lost mutation lock");
    assertAccessMock.mockResolvedValue({ allowed: true, signal: loss.signal, assertHeld: () => loss.signal.throwIfAborted() });
    readBufferMock.mockResolvedValue(Buffer.from("current body"));
    writeBufferMock.mockImplementationOnce(async (_node, _path, _body, assertHeld) => {
      loss.abort(refused);
      if (when === "before") assertHeld();
    });
    vi.mocked(prisma.fileEntry.update).mockClear();
    const restore = mod.restoreFileVersion({ fileEntryId: "fe_1", versionId: snap!.id, session });
    if (when === "before") await expect(restore).rejects.toBe(refused);
    else await expect(restore).rejects.toMatchObject({ code: "UPLOAD_OUTCOME_UNKNOWN" });
    expect(prisma.fileEntry.update).not.toHaveBeenCalled();
    const bodies = await Promise.all([...store.versions.values()].map(row => fs.readFile(path.join(tmpDir, row.blobRelativePath), "utf8")));
    expect(bodies).toEqual(["hello v1", "current body"]);
  });

  it.each([{ relativePath: "moved" }, { storageNodeId: "another-node" }, { isDeleted: true }])(
    "rejects a file changed while waiting for the overwrite lock (%j)", async change => {
      const mod = await import("@/lib/storage/file-versions");
      const { lockStorageFileOverwrite } = await import("@/lib/storage/file-overwrite-lock");
      const snap = await mod.snapshotFileVersionBeforeOverwrite({ fileEntryId: "fe_1", reason: "MANUAL" });
      vi.mocked(lockStorageFileOverwrite).mockImplementationOnce(async () => {
        store.entries.set("fe_1", { ...store.entries.get("fe_1"), ...change });
        return async () => {};
      });
      await expect(mod.restoreFileVersion({ fileEntryId: "fe_1", versionId: snap!.id, session }))
        .rejects.toThrow();
      expect(writeBufferMock).not.toHaveBeenCalled();
    },
  );

  it("rechecks a moved snapshot's read grant after waiting for the restore lock", async () => {
    const mod = await import("../file-versions");
    const { prisma } = await import("@/lib/db");
    const { lockStorageFileOverwrite } = await import("@/lib/storage/file-overwrite-lock");
    const snap = await mod.snapshotFileVersionBeforeOverwrite({ fileEntryId: "fe_1", reason: "EDIT" });
    store.entries.get("fe_1").relativePath = "public/notes.txt";
    const release = vi.fn(async () => {});
    vi.mocked(lockStorageFileOverwrite).mockImplementationOnce(async () => {
      vi.mocked(prisma.userStorageAccess.findMany).mockResolvedValueOnce([{
        id: "grant", userId: session.userId, storageNodeId: "node_1", pathPrefix: "public",
        canRead: true, canWrite: true, canDelete: false, quotaBytes: null, maxFileBytes: null,
        createdAt: new Date(), updatedAt: new Date(),
      }]);
      return release;
    });
    await expect(mod.restoreFileVersion({ fileEntryId: "fe_1", versionId: snap!.id, session }))
      .rejects.toMatchObject({ status: 404 });
    expect(release).toHaveBeenCalledTimes(1);
    expect(writeBufferMock).not.toHaveBeenCalled();
    expect(store.versions.size).toBe(1);
  });

  it.each([
    [{ driver: "SFTP", server: { host: "old.example" } }, { server: { host: "new.example" } }],
    [{ driver: "AGENT", agentFileShare: { rootIdentity: "first" } }, { agentFileShare: { rootIdentity: "second" } }],
    [{ driver: "WEBDAV", webdavConfigEncrypted: "previous" }, { webdavConfigEncrypted: "next" }],
  ])("refuses a different backend on the same node after waiting for the lock (%j)", async (initial, change) => {
    const mod = await import("../file-versions");
    const { lockStorageFileOverwrite } = await import("../file-overwrite-lock");
    const entry = store.entries.get("fe_1");
    Object.assign(entry.storageNode, initial);
    const snap = await mod.snapshotFileVersionBeforeOverwrite({ fileEntryId: entry.id, reason: "EDIT" });
    const release = vi.fn(async () => {});
    vi.mocked(lockStorageFileOverwrite).mockImplementationOnce(async () => {
      store.entries.set(entry.id, { ...entry, storageNode: { ...entry.storageNode, ...change } });
      return release;
    });
    await expect(mod.restoreFileVersion({ fileEntryId: entry.id, versionId: snap!.id, session, allowWithoutRestorePoint: true }))
      .rejects.toMatchObject({ status: 409 });
    expect(release).toHaveBeenCalledTimes(1);
    expect(store.versions.size).toBe(1);
    expect(writeBufferMock).not.toHaveBeenCalled();
  });

  it("pins the same paired Agent root for reading the restore point and publishing the version", async () => {
    const mod = await import("../file-versions");
    const entry = store.entries.get("fe_1");
    Object.assign(entry.storageNode, { driver: "AGENT", agentFileShare: { rootIdentity: "paired" } });
    const snap = await mod.snapshotFileVersionBeforeOverwrite({ fileEntryId: entry.id, reason: "EDIT" });
    await mod.restoreFileVersion({ fileEntryId: entry.id, versionId: snap!.id, session });
    const node = readBufferMock.mock.lastCall![0];
    expect(node.expectedRoot).toBe("paired");
    expect(statMock.mock.lastCall![0].storageNode).toBe(node);
    expect(writeBufferMock.mock.lastCall![0]).toBe(node);
  });

  it("skips oversize automatic snapshots BEFORE reading the body", async () => {
    process.env.FILE_VERSION_MAX_BYTES = "4";
    const mod = await import("@/lib/storage/file-versions");
    readBufferMock.mockResolvedValue(Buffer.from("too-big-content"));
    statMock.mockResolvedValue({ size: 10_000_000_000, lastModifiedMs: 1 });
    const snap = await mod.snapshotFileVersionBeforeOverwrite({
      fileEntryId: "fe_1",
      reason: "UPLOAD",
    });
    expect(snap).toBeNull();
    // Regression: a multi-GB overwrite source used to be buffered whole via
    // readStorageFileBuffer before the cap was applied (OOM). The stat
    // pre-check must reject it without reading a single byte.
    expect(readBufferMock).not.toHaveBeenCalled();
  });

  it("skips the snapshot when the backing object is already gone", async () => {
    const mod = await import("@/lib/storage/file-versions");
    statMock.mockResolvedValue(null);
    const snap = await mod.snapshotFileVersionBeforeOverwrite({
      fileEntryId: "fe_1",
      reason: "UPLOAD",
    });
    expect(snap).toBeNull();
    expect(readBufferMock).not.toHaveBeenCalled();
  });

  it("still enforces the cap on the bytes actually read (stat can be stale)", async () => {
    process.env.FILE_VERSION_MAX_BYTES = "4";
    const mod = await import("@/lib/storage/file-versions");
    statMock.mockResolvedValue({ size: 1, lastModifiedMs: 1_000 });
    readBufferMock.mockResolvedValue(Buffer.from("grew-between-stat-and-read"));
    const snap = await mod.snapshotFileVersionBeforeOverwrite({
      fileEntryId: "fe_1",
      reason: "UPLOAD",
      maxBytes: 8,
    });
    expect(readBufferMock).toHaveBeenCalledWith(expect.anything(), expect.any(String), 8);
    expect(snap).toBeNull();
  });

  it("refuses to restore over current content it could not snapshot, unless the caller allows it", async () => {
    const mod = await import("@/lib/storage/file-versions");
    const snap = await mod.snapshotFileVersionBeforeOverwrite({ fileEntryId: "fe_1", userId: "u1", reason: "MANUAL" });
    expect(snap).not.toBeNull();

    // The current file is now larger than a version may be: no restore point.
    statMock.mockResolvedValue({ size: 10_000_000_000, lastModifiedMs: 2_000 });
    writeBufferMock.mockClear();
    await expect(mod.restoreFileVersion({ fileEntryId: "fe_1", versionId: snap!.id, session }))
      .rejects.toMatchObject({ status: 409 });
    expect(writeBufferMock).not.toHaveBeenCalled();

    const forced = await mod.restoreFileVersion({
      fileEntryId: "fe_1",
      versionId: snap!.id,
      session,
      allowWithoutRestorePoint: true,
    });
    expect(forced.newRestorePoint).toBeNull();
    expect(writeBufferMock).toHaveBeenCalledTimes(1);
  });

  it("restores without asking when there is no current content to keep", async () => {
    const mod = await import("@/lib/storage/file-versions");
    const snap = await mod.snapshotFileVersionBeforeOverwrite({ fileEntryId: "fe_1", userId: "u1", reason: "MANUAL" });
    statMock.mockResolvedValue(null);
    const result = await mod.restoreFileVersion({ fileEntryId: "fe_1", versionId: snap!.id, session });
    expect(result.newRestorePoint).toBeNull();
    expect(writeBufferMock).toHaveBeenCalled();
  });

  it("keeps a new version's blob when the retention pass after it fails", async () => {
    const mod = await import("@/lib/storage/file-versions");
    const { prisma } = await import("@/lib/db");
    // Retention lists the surplus versions; a failed query there used to land
    // in the creation catch, which deleted the blob the new row points at.
    vi.mocked(prisma.fileVersion.findMany).mockRejectedValueOnce(new Error("connection reset"));
    const snap = await mod.snapshotFileVersionBeforeOverwrite({ fileEntryId: "fe_1", userId: "u1", reason: "MANUAL" });
    expect(snap).not.toBeNull();
    const row = store.versions.get(snap!.id);
    await expect(fs.readFile(path.join(tmpDir, row.blobRelativePath), "utf8")).resolves.toBe("hello v1");
  });

  it("removes the version blobs of entries whose rows are gone, and nothing else", async () => {
    const mod = await import("@/lib/storage/file-versions");
    const snap = await mod.snapshotFileVersionBeforeOverwrite({ fileEntryId: "fe_1", userId: "u1", reason: "MANUAL" });
    const kept = path.join(tmpDir, "node_1", "fe_2", "v1.bin");
    await fs.mkdir(path.dirname(kept), { recursive: true });
    await fs.writeFile(kept, "other file");

    // Ids reach a path: one that is not a plain id is skipped, never resolved.
    await mod.purgeFileEntryVersionDirectories("node_1", ["fe_1", "../node_1", "missing"]);

    await expect(fs.access(path.join(tmpDir, store.versions.get(snap!.id).blobRelativePath))).rejects.toThrow();
    await expect(fs.access(path.join(tmpDir, "node_1", "fe_1"))).rejects.toThrow();
    await expect(fs.readFile(kept, "utf8")).resolves.toBe("other file");
  });
});

