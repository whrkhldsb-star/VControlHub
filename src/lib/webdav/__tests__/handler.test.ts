/** @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import { WebDavHttpError } from "@/lib/storage/webdav-client";

/**
 * WebDAV verb handlers. The behaviours pinned here are the ones a client cannot
 * see going wrong until it has already lost data or exceeded a limit:
 *
 *   - a directory listing that is short but returns 207 (see listDirectChildren)
 *   - COPY duplicating bytes without charging them to the destination grant,
 *     which skips BOTH maxFileBytes and quotaBytes inside assertStorageAccess
 *   - a Destination header that points at a different storage node
 */

const mocks = vi.hoisted(() => ({
  shareLink: {
    findMany: vi.fn(async (): Promise<Array<{ id: string; path: string }>> => []),
    update: vi.fn(async () => ({})),
    updateMany: vi.fn(async () => ({ count: 0 })),
  },
  assertStorageAccess: vi.fn(),
  lockStorageFileOverwrite: vi.fn(async (_nodeId?: string, _path?: string, _source?: string) => async () => {}),
  logError: vi.fn(),
  recycledOnPath: vi.fn(),
  releaseStorageQuotaGuard: vi.fn(),
  storageNodeFindFirst: vi.fn(),
  fileEntryFindFirst: vi.fn(),
  indexCreate: vi.fn(),
  fileEntryUpdate: vi.fn(),
  fileEntryUpdateMany: vi.fn(),
  fileEntryFindMany: vi.fn(async (): Promise<Array<{ id: string; relativePath: string; entryType: string }>> => []),
  fileEntryDeleteMany: vi.fn(async () => ({ count: 0 })),
  fileEntryDelete: vi.fn(async () => ({})),
  fileVersionFindMany: vi.fn(async (): Promise<Array<{ fileEntryId: string }>> => []),
  purgeFileEntryVersionDirectories: vi.fn(async () => undefined),
  executeRaw: vi.fn(),
  queryRaw: vi.fn(),
  transaction: vi.fn(),
  openRepresentation: vi.fn(),
  streamStorageFile: vi.fn(),
  statBackingObject: vi.fn(async (): Promise<{ size: number; lastModifiedMs: number; isDirectory?: boolean } | null> => null),
  copyStorageFile: vi.fn(),
  writeStorageFileBuffer: vi.fn(),
  deleteStorageFileBuffer: vi.fn(),
  createFileEntry: vi.fn(),
  createManagedFolder: vi.fn(),
  deleteBackingObject: vi.fn(),
  renameBackingObject: vi.fn(),
  moveBackingObject: vi.fn(),
  snapshotFileVersionBeforeOverwrite: vi.fn(),
  readRequestBodyBuffer: vi.fn(),
  readStorageUploadMaxBytes: vi.fn(async () => 100 * 1024 * 1024),
  assertUploadDiskReserve: vi.fn(async () => undefined),
}));

vi.mock("../representation", async (original) => ({
  ...await original<typeof import("../representation")>(), openRepresentation: mocks.openRepresentation,
}));
vi.mock("@/lib/storage/file-overwrite-lock", () => ({ lockStorageFileOverwrite: mocks.lockStorageFileOverwrite }));
vi.mock("@/lib/db", () => ({
  isUniqueViolation: (e: { code?: string }) => e.code === "P2002",
  prisma: {
    storageNode: { findFirst: mocks.storageNodeFindFirst },
    // No recycle-bin rows at the destination unless a test says otherwise.
    fileEntry: {
      aggregate: vi.fn(async () => ({ _sum: { size: BigInt(0) }, _max: { size: BigInt(0) } })),
      findFirst: (args: { where: { isDeleted?: boolean; relativePath: string | { in: string[] } | { equals: string; mode?: string } } }) =>
        args.where.isDeleted && typeof args.where.relativePath === "object" && "in" in args.where.relativePath
          ? mocks.recycledOnPath(args.where.relativePath.in)
          : mocks.fileEntryFindFirst(
              typeof args.where.relativePath === "object" && "equals" in args.where.relativePath
                ? { ...args, where: { ...args.where, relativePath: args.where.relativePath.equals } }
                : args,
            ),
      findMany: mocks.fileEntryFindMany,
      create: mocks.indexCreate,
      updateMany: mocks.fileEntryUpdateMany,
      update: mocks.fileEntryUpdate,
      deleteMany: mocks.fileEntryDeleteMany,
    },
    fileVersion: { findMany: mocks.fileVersionFindMany },
    shareLink: mocks.shareLink,
    $queryRaw: mocks.queryRaw,
    $transaction: mocks.transaction,
  },
}));
vi.mock("@/lib/auth/team-scope", () => ({
  teamWhere: () => ({ teamId: "team_a" }),
  storageNodeTeamWhere: () => ({ teamId: "team_a" }),
}));
vi.mock("@/lib/storage/access-control", () => ({
  assertStorageAccess: mocks.assertStorageAccess,
  lockStorageWriteAccess: async (input: { storageNodeId: string; relativePath: string; sourcePath?: string }) => {
    const decision = await mocks.assertStorageAccess(input);
    if (!decision?.allowed) return decision;
    const releaseOverwrite = input.sourcePath !== undefined
      ? await mocks.lockStorageFileOverwrite(input.storageNodeId, input.relativePath, input.sourcePath)
      : await mocks.lockStorageFileOverwrite(input.storageNodeId, input.relativePath);
    decision.signal ??= new AbortController().signal;
    decision.assertHeld ??= () => decision.signal.throwIfAborted();
    decision.releaseQuotaGuard ??= releaseOverwrite;
    return decision;
  },
  releaseStorageQuotaGuard: mocks.releaseStorageQuotaGuard,
}));
vi.mock("@/lib/storage/file-content", async () => {
  const actual = await import("@/lib/storage/file-content");
  return {
    storageFileNodeSelect: actual.storageFileNodeSelect,
    streamStorageFile: mocks.streamStorageFile,
    copyStorageFile: mocks.copyStorageFile,
    writeStorageFileBuffer: mocks.writeStorageFileBuffer,
    // The PUT body streams to a temp file and lands through this (A4-16); the tests keep one fake for both.
    writeStorageFileFromLocalPath: mocks.writeStorageFileBuffer,
    deleteStorageFileBuffer: mocks.deleteStorageFileBuffer,
  };
});
vi.mock("@/lib/storage/upload-limits", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/storage/upload-limits")>(), readStorageUploadMaxBytes: mocks.readStorageUploadMaxBytes }));
vi.mock("@/lib/storage/upload-chunks", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/storage/upload-chunks")>(), assertUploadDiskReserve: mocks.assertUploadDiskReserve }));
vi.mock("@/lib/storage/fs-backend", () => ({
  createManagedFolder: mocks.createManagedFolder,
  deleteBackingObject: mocks.deleteBackingObject,
  renameBackingObject: mocks.renameBackingObject,
  moveBackingObject: mocks.moveBackingObject,
  statBackingObject: mocks.statBackingObject,
}));
vi.mock("@/lib/storage/service-entries", () => ({ createFileEntry: mocks.createFileEntry }));
vi.mock("@/lib/storage/file-versions", () => ({
  snapshotFileVersionBeforeOverwrite: mocks.snapshotFileVersionBeforeOverwrite,
  purgeFileEntryVersionDirectories: mocks.purgeFileEntryVersionDirectories,
}));
vi.mock("@/lib/http/request-body", async () => {
  const actual = await import("@/lib/http/request-body");
  return {
    readRequestBodyBuffer: mocks.readRequestBodyBuffer,
    RequestBodyTooLargeError: actual.RequestBodyTooLargeError,
  };
});
vi.mock("@/lib/i18n/service-translations", () => ({ t: (key: string) => key }));
vi.mock("@/lib/logging", () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: mocks.logError, debug: vi.fn() }),
}));

const {
  handleWebDavCopy,
  handleWebDavDelete,
  handleWebDavGetHead,
  handleWebDavMkcol,
  handleWebDavMove,
  handleWebDavOptions,
  handleWebDavPropFind,
  handleWebDavPut,
} = await import("../handler");

const SESSION = { userId: "u1", username: "alice", roles: ["operator"], currentTeamId: "team_a" };

function context(relativePath: string) {
  return {
    session: SESSION as never,
    storageNodeId: "n1",
    relativePath,
    requestUrl: new URL(`https://hub.example/api/webdav/n1/${relativePath}`),
    rangeHeader: null,
  };
}

/** The transaction client the handlers see. */
function txClient() {
  return {
    fileEntry: {
      update: mocks.fileEntryUpdate,
      updateMany: mocks.fileEntryUpdateMany,
      deleteMany: mocks.fileEntryDeleteMany,
      delete: mocks.fileEntryDelete,
    },
    shareLink: mocks.shareLink,
    $executeRaw: mocks.executeRaw,
  };
}

/** The index rows at a path and below it, as the handlers select them. */
function atOrBelow(relativePath: string, caseInsensitive = false) {
  const exact = caseInsensitive ? { in: [relativePath], mode: "insensitive" as const } : relativePath;
  const mode = caseInsensitive ? { mode: "insensitive" as const } : {};
  return { OR: [{ relativePath: exact }, { relativePath: { startsWith: `${relativePath}/`, ...mode } }] };
}

function shareRevokeWhere(relativePath: string, caseInsensitive = false) {
  const exact = caseInsensitive ? { in: [relativePath], mode: "insensitive" as const } : relativePath;
  const mode = caseInsensitive ? { mode: "insensitive" as const } : {};
  return { storageNodeId: "n1", revokedAt: null, OR: [{ path: exact }, { path: { startsWith: `${relativePath}/`, ...mode } }] };
}

function accessCalls() {
  return mocks.assertStorageAccess.mock.calls.map(
    (call) => call[0] as { relativePath: string; operation: string; writeBytes?: number },
  );
}

describe("webdav handlers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.openRepresentation.mockImplementation(async () => ({
      size: 5, etag: '"revision"', close: vi.fn(async () => {}), stream: async () => (await mocks.streamStorageFile()).stream,
    }));
    mocks.recycledOnPath.mockResolvedValue(null);
    mocks.createManagedFolder.mockResolvedValue({ created: true });
    mocks.assertStorageAccess.mockResolvedValue({ allowed: true });
    mocks.releaseStorageQuotaGuard.mockResolvedValue(undefined);
    mocks.storageNodeFindFirst.mockResolvedValue({ id: "n1", name: "docs", driver: "LOCAL", basePath: "/srv/docs" });
    mocks.snapshotFileVersionBeforeOverwrite.mockResolvedValue(undefined);
    mocks.fileEntryDeleteMany.mockResolvedValue({ count: 1 });
    mocks.indexCreate.mockResolvedValue({ id: "created", updatedAt: new Date(1) });
    mocks.queryRaw.mockResolvedValue([]);
    mocks.renameBackingObject.mockResolvedValue(undefined);
    mocks.deleteBackingObject.mockResolvedValue(undefined);
  });

  describe("physical destination protection", () => {
    it.each([handleWebDavMove, handleWebDavCopy])("checks an unindexed destination under the overwrite lock for Overwrite: F", async (handler) => {
      const ctx = context("source");
      mocks.fileEntryFindFirst.mockImplementation(async ({ where }) => where.relativePath === "source"
        ? { id: "s", entryType: "FILE", relativePath: "source", size: BigInt(2) } : null);
      mocks.statBackingObject.mockResolvedValueOnce({ size: 3, lastModifiedMs: 4 });
      await expect(handler(ctx, new Request(ctx.requestUrl, {
        headers: { destination: "/api/webdav/n1/other", overwrite: "F" },
      }))).rejects.toMatchObject({ status: 412 });
      expect(mocks.statBackingObject.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.lockStorageFileOverwrite.mock.invocationCallOrder[0]!);
      expect(mocks.renameBackingObject).not.toHaveBeenCalled();
      expect(mocks.copyStorageFile).not.toHaveBeenCalled();
    });

    it.each([
      ["AGENT", "docs/a", "docs/%61"], ["SFTP", "dir", "dir/"], ["AGENT", "dir", "dir/sub"], ["SFTP", "dir/sub", "dir"], ["SFTP", "folder/A.txt", "folder/a.txt"],
      ["AGENT", "Docs", "docs/child"], ["SFTP", "Docs/child", "docs"],
    ])("refuses overlapping MOVE paths before staging on %s (%s to %s)", async (driver, source, dest) => {
      mocks.storageNodeFindFirst.mockResolvedValue({ id: "n1", driver, basePath: "/C:/files", server: { operatingSystem: "WINDOWS" } });
      const ctx = context(source);
      await expect(handleWebDavMove(ctx, new Request(ctx.requestUrl, {
        headers: { destination: "/api/webdav/n1/" + dest },
      }))).rejects.toMatchObject({ status: 400 });
      expect(mocks.renameBackingObject).not.toHaveBeenCalled();
    });

    it("rejects PUT to an unindexed upstream collection before indexing or publishing", async () => {
      const ctx = context("docs");
      mocks.fileEntryFindFirst.mockResolvedValue(null);
      mocks.storageNodeFindFirst.mockResolvedValue({ id: "n1", driver: "WEBDAV" });
      mocks.statBackingObject.mockResolvedValueOnce({ size: 0, lastModifiedMs: 3, isDirectory: true });
      await expect(handleWebDavPut(ctx, new Request(ctx.requestUrl, { method: "PUT", body: "abc" }))).rejects.toMatchObject({ status: 409 });
      expect(mocks.writeStorageFileBuffer).not.toHaveBeenCalled();
      expect(mocks.indexCreate).not.toHaveBeenCalled();
    });

    it("rejects an unindexable MIME type before creating parents or staging bytes on the node", async () => {
      const ctx = context("newdir/file");
      await expect(handleWebDavPut(ctx, new Request(ctx.requestUrl, {
        method: "PUT", body: "new", headers: { "content-type": "x".repeat(256) },
      }))).rejects.toMatchObject({ status: 400 });
      expect(mocks.createManagedFolder).not.toHaveBeenCalled();
      expect(mocks.writeStorageFileBuffer).not.toHaveBeenCalled();
    });

    it("keeps the original bytes when indexing a PUT overwrite fails", async () => {
      const ctx = context("doc");
      mocks.fileEntryFindFirst.mockResolvedValue({ id: "f", updatedAt: new Date(1), entryType: "FILE" });
      mocks.fileEntryUpdate.mockRejectedValueOnce(new Error("index refused"));
      await expect(handleWebDavPut(ctx, new Request(ctx.requestUrl, { method: "PUT", body: "new" }))).rejects.toThrow("index refused");
      expect(mocks.writeStorageFileBuffer).not.toHaveBeenCalled();
    });

    it("aborts a stale DELETE before revoking shares or dropping descendants", async () => {
      const ctx = context("docs");
      const changedAt = new Date(24);
      mocks.fileEntryFindFirst.mockResolvedValue({ id: "d", entryType: "DIRECTORY", relativePath: "docs", updatedAt: changedAt });
      mocks.fileEntryDeleteMany.mockResolvedValueOnce({ count: 0 });
      mocks.transaction.mockImplementation(fn => fn(txClient()));
      await expect(handleWebDavDelete(ctx)).rejects.toMatchObject({ status: 409 });
      expect(mocks.lockStorageFileOverwrite).toHaveBeenCalledWith("n1", "docs");
      expect(mocks.fileEntryDeleteMany).toHaveBeenCalledExactlyOnceWith({
        where: { id: "d", updatedAt: changedAt, isDeleted: false, storageNodeId: "n1", relativePath: "docs" },
      });
      expect(mocks.shareLink.updateMany).not.toHaveBeenCalled();
      expect(mocks.deleteBackingObject).not.toHaveBeenCalled();
      expect(mocks.moveBackingObject).toHaveBeenCalledWith(expect.objectContaining({
        oldRelativePath: expect.stringMatching(/^\.vcontrolhub-webdav-delete-.*\.staged$/), newRelativePath: "docs",
      }));
    });
  });

  describe("recycled ancestor", () => {
    beforeEach(() => {
      mocks.storageNodeFindFirst.mockResolvedValue({ id: "n1", driver: "SFTP", basePath: "/srv/docs" });
      mocks.recycledOnPath.mockImplementation(async (paths: string[]) => paths.includes("trash") ? { id: "d1" } : null);
      mocks.fileEntryFindFirst.mockImplementation(async (args: { where: { relativePath: string } }) => (
        args.where.relativePath === "source.txt"
          ? { id: "source", entryType: "FILE", relativePath: "source.txt", size: BigInt(4) }
          : null
      ));
    });

    it.each(["MKCOL", "PUT"])("refuses %s inside a recycled SFTP directory before creating or deleting backing objects", async (verb) => {
      const ctx = context("trash/new");
      const response = verb === "MKCOL" ? handleWebDavMkcol(ctx) : handleWebDavPut(ctx, new Request(ctx.requestUrl, { method: "PUT", body: "data" }));
      await expect(response).rejects.toMatchObject({ status: 409 });
      expect(mocks.createManagedFolder).not.toHaveBeenCalled();
      expect(mocks.deleteBackingObject).not.toHaveBeenCalled();
      expect(mocks.writeStorageFileBuffer).not.toHaveBeenCalled();
      expect(mocks.createFileEntry).not.toHaveBeenCalled();
    });

    it.each(["GET", "HEAD", "PROPFIND"] as const)("hides descendants from %s", async (verb) => {
      const ctx = context("trash/nested/doc");
      const response = verb === "PROPFIND" ? handleWebDavPropFind(ctx, "1") : handleWebDavGetHead(ctx, verb);
      await expect(response).rejects.toMatchObject({ status: 404 });
      expect(mocks.fileEntryFindFirst).not.toHaveBeenCalled();
      expect(mocks.queryRaw).not.toHaveBeenCalled();
      expect(mocks.streamStorageFile).not.toHaveBeenCalled();
    });

    it.each([["MOVE", handleWebDavMove], ["COPY", handleWebDavCopy]] as const)("refuses %s into a recycled SFTP directory", async (_, handler) => {
      const ctx = context("source.txt");
      await expect(handler(ctx, new Request(ctx.requestUrl, { headers: { destination: "/api/webdav/n1/trash/doc" } }))).rejects.toMatchObject({ status: 409 });
      expect(mocks.renameBackingObject).not.toHaveBeenCalled();
      expect(mocks.copyStorageFile).not.toHaveBeenCalled();
    });
  });

  describe("PROPFIND", () => {
    it("refuses Depth: infinity instead of walking the whole tree", async () => {
      const response = await handleWebDavPropFind(context(""), "infinity");

      expect(response.status).toBe(403);
      expect(mocks.assertStorageAccess).not.toHaveBeenCalled();
    });

    it("lists the node root plus its direct children", async () => {
      mocks.queryRaw.mockResolvedValue([
        {
          id: "d1",
          name: "photos",
          relativePath: "photos",
          entryType: "DIRECTORY",
          size: null,
          mimeType: null,
          updatedAt: new Date("2026-02-01T00:00:00Z"),
        },
        {
          id: "f1",
          name: "notes.txt",
          relativePath: "notes.txt",
          entryType: "FILE",
          size: BigInt(42),
          mimeType: "text/plain",
          updatedAt: new Date("2026-02-02T00:00:00Z"),
        },
      ]);

      const response = await handleWebDavPropFind(context(""), "1");
      const xml = await response.text();

      expect(response.status).toBe(207);
      expect(xml).toContain("<D:href>/api/webdav/n1/</D:href>");
      expect(xml).toContain("<D:href>/api/webdav/n1/photos/</D:href>");
      expect(xml).toContain("<D:href>/api/webdav/n1/notes.txt</D:href>");
      expect(xml).toContain("<D:getcontentlength>42</D:getcontentlength>");
    });

    it("does not query children at all for Depth: 0", async () => {
      const response = await handleWebDavPropFind(context(""), "0");

      expect(response.status).toBe(207);
      expect(mocks.queryRaw).not.toHaveBeenCalled();
    });

    it("answers 507 rather than a silently short listing", async () => {
      // A short 207 is indistinguishable from deletions to a sync client, which
      // is why truncation has to surface as an error.
      mocks.fileEntryFindFirst.mockResolvedValue({
        id: "d1",
        name: "big",
        relativePath: "big",
        entryType: "DIRECTORY",
        size: null,
        updatedAt: new Date(),
      });
      mocks.queryRaw.mockResolvedValue(
        Array.from({ length: 5001 }, (_, index) => ({
          id: `f${index}`,
          name: `f${index}`,
          relativePath: `big/f${index}`,
          entryType: "FILE",
          size: BigInt(1),
          mimeType: null,
          updatedAt: new Date(),
        })),
      );

      const response = await handleWebDavPropFind(context("big"), "1");

      expect(response.status).toBe(507);
      expect(await response.text()).toContain("collectionTooLargeToList");
    });

    it("404s a path with no index row", async () => {
      mocks.fileEntryFindFirst.mockResolvedValue(null);

      await expect(handleWebDavPropFind(context("gone.txt"), "1")).rejects.toThrow(
        "backend.webdav.resourceNotFound",
      );
    });

    it("does not enumerate children of a file", async () => {
      mocks.fileEntryFindFirst.mockResolvedValue({
        id: "f1",
        name: "a.txt",
        relativePath: "a.txt",
        entryType: "FILE",
        size: BigInt(3),
        updatedAt: new Date(),
      });

      await handleWebDavPropFind(context("a.txt"), "1");

      expect(mocks.queryRaw).not.toHaveBeenCalled();
    });
  });

  describe("GET/HEAD", () => {
    it("recomputes a Range when the pinned remote revision changes before GET", async () => {
      mocks.fileEntryFindFirst.mockResolvedValue({ name: "remote", relativePath: "remote", entryType: "FILE" });
      const close = vi.fn(async () => {});
      mocks.openRepresentation
        .mockResolvedValueOnce({ size: 10, etag: '"first"', close, stream: async () => { throw new WebDavHttpError(412); } })
        .mockResolvedValueOnce({ size: 4, etag: '"next"', close });
      const response = await handleWebDavGetHead({ ...context("remote"), rangeHeader: "bytes=6-8" }, "GET");
      expect(response.status).toBe(416);
      expect(response.headers.get("Content-Range")).toBe("bytes */4");
      expect(close).toHaveBeenCalledTimes(2);
    });

    it("checks read access before touching the index", async () => {
      // Once-only: the beforeEach default (allowed) must keep serving the
      // sibling tests in this describe.
      mocks.assertStorageAccess.mockResolvedValueOnce({ allowed: false, reason: "no_access" });

      // The denial code renders through storageAccessDeniedCopy (the i18n
      // barrel is mocked to identity), never the raw decision code.
      await expect(handleWebDavGetHead(context("a.bin"), "GET")).rejects.toThrow(
        "backend.storageHardening.access.noAccess",
      );
      expect(mocks.fileEntryFindFirst).not.toHaveBeenCalled();
    });

    it("closes the size probe when the index has no recorded size", async () => {
      mocks.fileEntryFindFirst.mockResolvedValue({
        id: "f1",
        name: "a.bin",
        relativePath: "a.bin",
        entryType: "FILE",
        size: null,
        mimeType: null,
        updatedAt: new Date("2026-03-01T00:00:00Z"),
      });
      const close = vi.fn();
      mocks.openRepresentation.mockResolvedValueOnce({ size: 7, close, etag: '"7"' });

      const response = await handleWebDavGetHead(context("a.bin"), "HEAD");

      expect(response.headers.get("Content-Length")).toBe("7");
      expect(close).toHaveBeenCalledOnce();
      // A metadata stat, not a read stream: opening one only to close its SSH
      // connection at once failed its SFTP open, reported as an unheard
      // 'error' event (thrown, ending the process). Earlier it leaked the fd
      // or SSH client.
      expect(mocks.streamStorageFile).not.toHaveBeenCalled();
    });

    it("serves a satisfiable range as 206 with Content-Range", async () => {
      mocks.fileEntryFindFirst.mockResolvedValue({
        id: "f1",
        name: "a.bin",
        relativePath: "a.bin",
        entryType: "FILE",
        size: BigInt(100),
        mimeType: "application/octet-stream",
        updatedAt: new Date(),
      });

      mocks.openRepresentation.mockResolvedValueOnce({ size: 100, etag: '"100"', close: vi.fn() });
      const response = await handleWebDavGetHead(
        { ...context("a.bin"), rangeHeader: "bytes=10-19" },
        "HEAD",
      );

      expect(response.status).toBe(206);
      expect(response.headers.get("Content-Range")).toBe("bytes 10-19/100");
      expect(response.headers.get("Content-Length")).toBe("10");
    });
  });

  describe("PUT", () => {
    it("charges the body size to the write grant and always releases the guard", async () => {
      const guard = { allowed: true, releaseQuotaGuard: vi.fn() };
      mocks.assertStorageAccess.mockResolvedValue(guard);
      mocks.fileEntryFindFirst.mockResolvedValue(null);
      mocks.createFileEntry.mockResolvedValue({ id: "f_new" });

      const response = await handleWebDavPut(
        context("dir/a.bin"),
        new Request("https://hub.example/api/webdav/n1/dir/a.bin", { method: "PUT", body: Buffer.alloc(1234) }),
      );

      expect(response.status).toBe(201);
      expect(accessCalls()[0]).toMatchObject({
        relativePath: "dir/a.bin",
        operation: "write",
        writeBytes: 0,
      });
      expect(accessCalls()[1]).toMatchObject({
        relativePath: "dir/a.bin",
        operation: "write",
        writeBytes: 1234,
      });
      expect(mocks.releaseStorageQuotaGuard).toHaveBeenCalledTimes(2);
      expect(mocks.releaseStorageQuotaGuard).toHaveBeenCalledWith(guard);
      expect(mocks.writeStorageFileBuffer.mock.lastCall?.[3].guard).toBe(guard);
    });

    it("releases the guard even when the write fails", async () => {
      const guard = { allowed: true, releaseQuotaGuard: vi.fn() };
      mocks.assertStorageAccess.mockResolvedValue(guard);
      mocks.fileEntryFindFirst.mockResolvedValue(null);
      mocks.writeStorageFileBuffer.mockRejectedValue(new Error("disk full"));

      await expect(
        handleWebDavPut(
          context("a.bin"),
          new Request("https://hub.example/api/webdav/n1/a.bin", { method: "PUT", body: Buffer.alloc(4) }),
        ),
      ).rejects.toThrow("disk full");
      expect(mocks.releaseStorageQuotaGuard).toHaveBeenCalledWith(guard);
    });

    it("answers 413 for an oversized body and releases pre-flight access without storing", async () => {
      // The limit is the storage upload setting (A4-16): one byte here, two in the body.
      mocks.readStorageUploadMaxBytes.mockResolvedValueOnce(1);

      const response = await handleWebDavPut(
        context("a.bin"),
        new Request("https://hub.example/api/webdav/n1/a.bin", { method: "PUT", body: "xx" }),
      );

      expect(response.status).toBe(413);
      expect(mocks.releaseStorageQuotaGuard).toHaveBeenCalledTimes(1);
      expect(mocks.writeStorageFileBuffer).not.toHaveBeenCalled();
    });

    it("fails fast before buffering when node is missing, write access is denied, or disk reserve is low", async () => {
      const makeStream = () => {
        const pull = vi.fn();
        return {
          pull,
          stream: new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                pull();
                controller.enqueue(new Uint8Array([1, 2, 3]));
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
        };
      };

      // 1. Missing/foreign node
      mocks.storageNodeFindFirst.mockResolvedValueOnce(null);
      const missingBody = makeStream();
      await expect(
        handleWebDavPut(
          context("a.bin"),
          { headers: new Headers(), body: missingBody.stream } as unknown as Request,
        ),
      ).rejects.toMatchObject({ status: 404 });
      expect(missingBody.pull).not.toHaveBeenCalled();
      expect(mocks.assertUploadDiskReserve).not.toHaveBeenCalled();

      // 2. Denied write grant
      mocks.assertStorageAccess.mockResolvedValueOnce({ allowed: false, reason: "no_access" });
      const deniedBody = makeStream();
      await expect(
        handleWebDavPut(
          context("a.bin"),
          { headers: new Headers(), body: deniedBody.stream } as unknown as Request,
        ),
      ).rejects.toMatchObject({ status: 422 });
      expect(deniedBody.pull).not.toHaveBeenCalled();
      expect(mocks.assertUploadDiskReserve).not.toHaveBeenCalled();

      // 3. Low disk reserve -> 507 Insufficient Storage
      const { MediaUploadError } = await import("@/lib/storage/upload-types");
      mocks.assertUploadDiskReserve.mockRejectedValueOnce(
        new MediaUploadError("insufficient_storage", "Not enough free disk space"),
      );
      const lowDiskBody = makeStream();
      const response = await handleWebDavPut(
        context("a.bin"),
        { headers: new Headers({ "content-length": "1024" }), body: lowDiskBody.stream } as unknown as Request,
      );
      expect(response.status).toBe(507);
      expect(lowDiskBody.pull).not.toHaveBeenCalled();
      expect(mocks.assertUploadDiskReserve).toHaveBeenCalledWith(1024);
    });

    it("refuses to replace a collection with a file", async () => {
      mocks.readRequestBodyBuffer.mockResolvedValue(Buffer.alloc(4));
      mocks.fileEntryFindFirst.mockResolvedValue({ id: "d1", entryType: "DIRECTORY" });

      await expect(
        handleWebDavPut(
          context("dir"),
          new Request("https://hub.example/api/webdav/n1/dir", { method: "PUT" }),
        ),
      ).rejects.toThrow("backend.webdav.cannotOverwriteACollectionWithAFile");
      expect(mocks.writeStorageFileBuffer).not.toHaveBeenCalled();
    });

    it("refuses a PUT at the collection root", async () => {
      await expect(
        handleWebDavPut(
          context(""),
          new Request("https://hub.example/api/webdav/n1", { method: "PUT" }),
        ),
      ).rejects.toThrow("backend.webdav.cannotPutToCollectionRoot");
    });
  });

  describe("DELETE", () => {
    it.each([["docs/my_file.txt", "docs/my\\_file.txt/"], ["docs/%", "docs/\\%/"]])("keeps siblings such as docs/my-file.txt out of DELETE for %s on Windows SFTP", async (relativePath, prefix) => {
      mocks.storageNodeFindFirst.mockResolvedValue({ id: "n1", driver: "SFTP", basePath: "/C:/files" });
      mocks.fileEntryFindFirst.mockResolvedValue({ id: "f1", entryType: "FILE", relativePath });
      mocks.transaction.mockImplementation(async fn => fn(txClient()));
      expect((await handleWebDavDelete(context(relativePath))).status).toBe(204);
      const exact = { in: [relativePath], mode: "insensitive" };
      const subtree = { startsWith: prefix, mode: "insensitive" };
      expect(mocks.shareLink.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ OR: [{ path: exact }, { path: subtree }] }) }));
      expect(mocks.fileVersionFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { fileEntry: { storageNodeId: "n1", OR: [{ relativePath: exact }, { relativePath: subtree }] } } }));
    });
    it("asks for delete access, not write access", async () => {
      mocks.fileEntryFindFirst.mockResolvedValue({
        id: "f1",
        entryType: "FILE",
        relativePath: "a.txt",
      });
      mocks.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) =>
        fn(txClient()),
      );

      const response = await handleWebDavDelete(context("a.txt"));

      expect(response.status).toBe(204);
      expect(accessCalls()[0]?.operation).toBe("delete");
    });

    it("deletes a directory for good after matching its identity, then removes descendants, links and version blobs", async () => {
      mocks.fileEntryFindFirst.mockResolvedValue({
        id: "d1",
        entryType: "DIRECTORY",
        relativePath: "docs",
      });
      mocks.fileVersionFindMany.mockResolvedValueOnce([{ fileEntryId: "f9" }]);
      mocks.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) =>
        fn(txClient()),
      );

      const response = await handleWebDavDelete(context("docs"));

      expect(response.status).toBe(204);
      // Regression: the rows went to the recycle bin with a batch id, though
      // the bytes are deleted right after — entries that could never be
      // restored. They go like a permanent delete in the file manager, the
      // recycle-bin rows below the folder (whose bytes go too) included.
      expect(mocks.fileEntryUpdate).not.toHaveBeenCalled();
      expect(mocks.fileEntryUpdateMany).not.toHaveBeenCalled();
      expect(mocks.fileEntryDeleteMany).toHaveBeenCalledTimes(2);
      expect(mocks.fileEntryDeleteMany).toHaveBeenNthCalledWith(1, {
        where: expect.objectContaining({ storageNodeId: "n1", id: "d1", isDeleted: false, relativePath: "docs" }),
      });
      const ci = process.platform === "win32";
      expect(mocks.fileEntryDeleteMany).toHaveBeenNthCalledWith(2, {
        where: { storageNodeId: "n1", relativePath: { startsWith: "docs/", ...(ci ? { mode: "insensitive" } : {}) } },
      });
      // A link to the folder, or into it, must not serve what is put there later.
      expect(mocks.shareLink.updateMany).toHaveBeenCalledWith({
        where: shareRevokeWhere("docs", ci),
        data: { revokedAt: expect.any(Date) },
      });
      expect(mocks.fileVersionFindMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { fileEntry: { storageNodeId: "n1", ...atOrBelow("docs", ci) } },
      }));
      expect(mocks.purgeFileEntryVersionDirectories).toHaveBeenCalledWith("n1", ["f9"]);
      expect(mocks.purgeFileEntryVersionDirectories.mock.invocationCallOrder[0]!).toBeGreaterThan(
        mocks.transaction.mock.invocationCallOrder[0]!,
      );
    });

    it("restores the staged bytes when the index transaction fails", async () => {
      mocks.fileEntryFindFirst.mockResolvedValue({
        id: "f1",
        entryType: "FILE",
        relativePath: "a.txt",
      });
      mocks.transaction.mockRejectedValue(new Error("deadlock"));

      await expect(handleWebDavDelete(context("a.txt"))).rejects.toThrow("deadlock");

      // Staged away first, then renamed back — never left as an unindexed orphan.
      const renames = mocks.renameBackingObject.mock.calls.map(
        (call) => call[0] as { oldRelativePath: string; newRelativePath: string },
      );
      expect(renames[0]?.oldRelativePath).toBe("a.txt");
      expect(mocks.moveBackingObject).toHaveBeenCalledWith(expect.objectContaining({
        oldRelativePath: renames[0]?.newRelativePath, newRelativePath: "a.txt",
      }));
      expect(mocks.deleteBackingObject).not.toHaveBeenCalled();
      // The file is back, and so is its history.
      expect(mocks.purgeFileEntryVersionDirectories).not.toHaveBeenCalled();
    });

    it("refuses to delete the collection root", async () => {
      await expect(handleWebDavDelete(context(""))).rejects.toThrow(
        "backend.webdav.cannotDeleteCollectionRoot",
      );
    });
  });

  describe("Destination header", () => {
    beforeEach(() => {
      vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
      vi.stubEnv("APP_BASE_URL", "https://public.example");
    });
    afterEach(() => vi.unstubAllEnvs());

    function moveWith(destination: string) {
      return handleWebDavMove(
        context("a.txt"),
        new Request("https://hub.example/api/webdav/n1/a.txt", {
          method: "POST",
          headers: { destination },
        }),
      );
    }

    it("refuses a cross-origin destination", async () => {
      await expect(moveWith("https://evil.example/api/webdav/n1/b.txt")).rejects.toThrow(
        "backend.webdav.destinationMustStayOnTheSameOrigin",
      );
    });

    it("refuses a node id that merely shares a prefix", async () => {
      // "/api/webdav/n1-evil/..." must not satisfy a request scoped to node "n1".
      await expect(moveWith("/api/webdav/n1-evil/b.txt")).rejects.toThrow(
        "backend.webdav.destinationMustStayOnTheSameStorageNode",
      );
    });

    it("refuses a destination on another storage node", async () => {
      await expect(moveWith("/api/webdav/n2/b.txt")).rejects.toThrow(
        "backend.webdav.destinationMustStayOnTheSameStorageNode",
      );
    });

    it("keeps node boundaries on the configured public origin", async () => {
      await expect(moveWith("https://public.example/api/webdav/n2/b.txt")).rejects.toThrow(
        "backend.webdav.destinationMustStayOnTheSameStorageNode",
      );
    });

    it("does not trust a malformed configured public origin", async () => {
      vi.stubEnv("APP_BASE_URL", "not a URL");
      await expect(moveWith("https://evil.example/api/webdav/n1/b.txt")).rejects.toThrow(
        "backend.webdav.destinationMustStayOnTheSameOrigin",
      );
    });

    it("requires the header at all", async () => {
      await expect(
        handleWebDavMove(
          context("a.txt"),
          new Request("https://hub.example/api/webdav/n1/a.txt", { method: "POST" }),
        ),
      ).rejects.toThrow("backend.webdav.destinationHeaderRequired");
    });

    it.each(["/api/webdav/n1/moved/b.txt", "https://public.example/api/webdav/n1/moved/b.txt"])("accepts a same-node destination with both access checks: %s", async (destination) => {
      mocks.fileEntryFindFirst.mockImplementation(async (args: { where: { relativePath: string } }) =>
        args.where.relativePath === "a.txt"
          ? { id: "f1", entryType: "FILE", relativePath: "a.txt" }
          : null,
      );
      mocks.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) =>
        fn(txClient()),
      );

      const response = await moveWith(destination);

      expect(response.status).toBe(201);
      expect(accessCalls().map((call) => `${call.operation}:${call.relativePath}`)).toEqual([
        "read:a.txt",
        "write:a.txt",
        "write:moved/b.txt",
      ]);
      // File moves rewrite no descendants; whatever held the destination path
      // (stale recycle-bin rows) is dropped, not kept as a tombstone.
      expect(mocks.executeRaw).not.toHaveBeenCalled();
      expect(mocks.fileEntryDeleteMany).toHaveBeenCalledWith({ where: { storageNodeId: "n1", ...atOrBelow("moved/b.txt", process.platform === "win32") } });
    });

    it("moves the live shares of a moved file with it", async () => {
      // Left at the old path, a share broke, and served whatever was later
      // created there.
      mocks.fileEntryFindFirst.mockImplementation(async (args: { where: { relativePath: string } }) =>
        args.where.relativePath === "a.txt"
          ? { id: "f1", entryType: "FILE", relativePath: "a.txt" }
          : null,
      );
      mocks.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) =>
        fn(txClient()),
      );
      mocks.shareLink.findMany.mockResolvedValueOnce([{ id: "s1", path: "a.txt" }]);

      const response = await moveWith("/api/webdav/n1/moved/b.txt");

      expect(response.status).toBe(201);
      expect(mocks.shareLink.update).toHaveBeenCalledWith({ where: { id: "s1" }, data: { path: "moved/b.txt" } });
    });

    it("rewrites a moved directory's descendants in ONE statement", async () => {
      mocks.fileEntryFindFirst.mockImplementation(async (args: { where: { relativePath: string } }) =>
        args.where.relativePath === "docs"
          ? { id: "d1", entryType: "DIRECTORY", relativePath: "docs" }
          : null,
      );
      mocks.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) =>
        fn(txClient()),
      );
      mocks.executeRaw.mockResolvedValue(3);

      const response = await handleWebDavMove(
        context("docs"),
        new Request("https://hub.example/api/webdav/n1/docs", {
          method: "POST",
          headers: { destination: "/api/webdav/n1/manuals" },
        }),
      );

      expect(response.status).toBe(201);
      // Regression: descendant rewrites used to be one UPDATE round-trip per
      // child inside the transaction; they must now be one statement.
      expect(mocks.executeRaw).toHaveBeenCalledTimes(1);
      const statements = mocks.executeRaw.mock.calls.map((call) => String(call[0]));
      expect(statements[0]).toContain("UPDATE file_entries");
      expect(statements[0]).toContain("regexp_replace");
      // UTC wall time, as every column holds: a bare now() follows the
      // session time zone of a PostgreSQL not set to UTC.
      for (const statement of statements) expect(statement).toContain(`"updatedAt" = (now() AT TIME ZONE 'UTC')`);
    });

    it("needs delete permission, not just write, to replace a folder by MOVE (Overwrite:T deletes it)", async () => {
      mocks.fileEntryFindFirst.mockImplementation(async (args: { where: { relativePath: string } }) =>
        args.where.relativePath === "draft.txt"
          ? { id: "f1", entryType: "FILE", relativePath: "draft.txt", mimeType: "text/plain", size: BigInt(3) }
          : args.where.relativePath === "photos"
            ? { id: "d1", entryType: "DIRECTORY", relativePath: "photos", mimeType: null, size: BigInt(0) }
            : null,
      );
      mocks.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) => fn(txClient()));
      // The caller may write but not delete (once for each of the two attempts below, so nothing leaks into other tests).
      const writeOnly = async (input: { operation: string }) =>
        input.operation === "delete" ? { allowed: false, reason: "no_access" } : { allowed: true };
      mocks.assertStorageAccess
        .mockImplementationOnce(writeOnly)
        .mockImplementationOnce(writeOnly)
        .mockImplementationOnce(writeOnly)
        .mockImplementationOnce(writeOnly);

      await expect(
        handleWebDavMove(
          context("draft.txt"),
          new Request("https://hub.example/api/webdav/n1/draft.txt", {
            method: "POST",
            headers: { destination: "/api/webdav/n1/photos" },
          }),
        ),
      ).rejects.toThrow();

      expect(accessCalls()).toContainEqual(expect.objectContaining({ relativePath: "photos", operation: "delete" }));
      expect(mocks.renameBackingObject).not.toHaveBeenCalled();
      expect(mocks.fileEntryDeleteMany).not.toHaveBeenCalled();
    });

    it("keeps the destination's entry when a file replaces a file, as an editor's atomic save does", async () => {
      mocks.fileEntryFindFirst.mockImplementation(async (args: { where: { relativePath: string } }) =>
        args.where.relativePath === ".~report.docx.tmp"
          ? { id: "tmp1", entryType: "FILE", relativePath: ".~report.docx.tmp", mimeType: "application/msword", size: BigInt(42) }
          : args.where.relativePath === "report.docx"
            ? { id: "doc1", entryType: "FILE", relativePath: "report.docx", mimeType: "application/msword", size: BigInt(40) }
            : null,
      );
      mocks.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) => fn(txClient()));
      mocks.snapshotFileVersionBeforeOverwrite.mockResolvedValue({ id: "v1" });

      const response = await handleWebDavMove(
        context(".~report.docx.tmp"),
        new Request("https://hub.example/api/webdav/n1/.~report.docx.tmp", {
          method: "POST",
          headers: { destination: "/api/webdav/n1/report.docx" },
        }),
      );

      expect(response.status).toBe(204);
      // Regression: every such save sent report.docx's row to the recycle bin
      // under a tombstone path — an entry that could never be restored, its
      // versions out of reach — and kept the replaced content nowhere.
      expect(mocks.snapshotFileVersionBeforeOverwrite).toHaveBeenCalledWith(expect.objectContaining({ fileEntryId: "doc1" }));
      expect(mocks.snapshotFileVersionBeforeOverwrite.mock.invocationCallOrder[0]!).toBeLessThan(
        mocks.renameBackingObject.mock.invocationCallOrder[0]!,
      );
      expect(mocks.fileEntryDeleteMany).toHaveBeenCalledWith({
        where: { storageNodeId: "n1", ...atOrBelow("report.docx", process.platform === "win32"), id: { not: "doc1" } },
      });
      expect(mocks.fileEntryDelete).toHaveBeenCalledWith({ where: { id: "tmp1" } });
      expect(mocks.fileEntryUpdate).toHaveBeenCalledWith({
        where: { id: "doc1" },
        data: { mimeType: "application/msword", size: BigInt(42) },
      });
      expect(mocks.fileEntryUpdate).toHaveBeenCalledTimes(1);
      // Its links keep working; the temporary file's own versions go.
      expect(mocks.shareLink.updateMany).not.toHaveBeenCalled();
      expect(mocks.purgeFileEntryVersionDirectories).toHaveBeenCalledWith("n1", ["tmp1"]);
    });

    it.each([
      { driver: "LOCAL", basePath: "/srv/docs", ignoresCase: process.platform === "win32" },
      { driver: "SFTP", basePath: "/C:/files", ignoresCase: true },
    ])("drops replaced folder rows and revokes their links on $driver", async ({ driver, basePath, ignoresCase }) => {
      mocks.storageNodeFindFirst.mockResolvedValue({ id: "n1", name: "docs", driver, basePath });
      mocks.fileEntryFindFirst.mockImplementation(async (args: { where: { relativePath: string } }) =>
        args.where.relativePath === "docs"
          ? { id: "d1", entryType: "DIRECTORY", relativePath: "docs" }
          : args.where.relativePath === "manuals"
            ? { id: "d2", entryType: "DIRECTORY", relativePath: "manuals" }
            : null,
      );
      mocks.fileVersionFindMany.mockResolvedValueOnce([{ fileEntryId: "m7" }]);
      mocks.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) => fn(txClient()));

      const response = await handleWebDavMove(
        context("docs"),
        new Request("https://hub.example/api/webdav/n1/docs", {
          method: "POST",
          headers: { destination: "/api/webdav/n1/manuals" },
        }),
      );

      expect(response.status).toBe(204);
      expect(mocks.snapshotFileVersionBeforeOverwrite).not.toHaveBeenCalled();
      const replacedRows = { storageNodeId: "n1", ...atOrBelow("manuals", ignoresCase) };
      expect(mocks.fileVersionFindMany).toHaveBeenCalledWith({
        where: { fileEntry: replacedRows },
        select: { fileEntryId: true },
        distinct: ["fileEntryId"],
      });
      expect(mocks.fileEntryDeleteMany).toHaveBeenCalledWith({ where: replacedRows });
      expect(mocks.shareLink.updateMany).toHaveBeenCalledWith({
        where: shareRevokeWhere("manuals", ignoresCase),
        data: { revokedAt: expect.any(Date) },
      });
      // The moved folder keeps its own row.
      expect(mocks.fileEntryDelete).not.toHaveBeenCalled();
      expect(mocks.fileEntryUpdate).toHaveBeenCalledWith({ where: { id: "d1" }, data: { relativePath: "manuals", name: "manuals" } });
      expect(mocks.purgeFileEntryVersionDirectories).toHaveBeenCalledWith("n1", ["m7"]);
    });
  });

  describe("COPY", () => {
    beforeEach(() => {
      mocks.fileEntryFindFirst.mockImplementation(async (args: { where: { relativePath: string } }) =>
        args.where.relativePath === "a.bin"
          ? { id: "f1", entryType: "FILE", relativePath: "a.bin", mimeType: "application/pdf", size: BigInt(900) }
          : null,
      );
      mocks.copyStorageFile.mockResolvedValue({ size: 900 });
      mocks.createFileEntry.mockResolvedValue({ id: "f_copy" });
    });

    function copyWith(destination: string) {
      return handleWebDavCopy(
        context("a.bin"),
        new Request("https://hub.example/api/webdav/n1/a.bin", {
          method: "POST",
          headers: { destination },
        }),
      );
    }

    it("charges the copied bytes to the destination grant", async () => {
      const response = await copyWith("/api/webdav/n1/b.bin");

      expect(response.status).toBe(201);
      // Without writeBytes, assertStorageAccess evaluates neither maxFileBytes
      // nor quotaBytes, so COPY could duplicate past its own capacity limit.
      expect(accessCalls()).toEqual([
        expect.objectContaining({ relativePath: "a.bin", operation: "read" }),
        expect.objectContaining({ relativePath: "b.bin", operation: "write" }),
        expect.objectContaining({ relativePath: "b.bin", operation: "write", writeBytes: 900 }),
      ]);
    });

    it("drops recycle-bin rows whose bytes are gone instead of keeping them as tombstones", async () => {
      mocks.fileEntryFindMany.mockResolvedValueOnce([{ id: "old1", relativePath: "b.bin/stale", entryType: "FILE" }]);
      mocks.fileVersionFindMany.mockResolvedValueOnce([{ fileEntryId: "old1" }]);

      const response = await copyWith("/api/webdav/n1/b.bin");

      expect(response.status).toBe(201);
      expect(mocks.executeRaw).not.toHaveBeenCalled();
      expect(mocks.fileEntryDeleteMany).toHaveBeenCalledWith({ where: { storageNodeId: "n1", ...atOrBelow("b.bin", process.platform === "win32") } });
      expect(mocks.shareLink.updateMany).toHaveBeenCalledWith({
        where: shareRevokeWhere("b.bin", process.platform === "win32"),
        data: { revokedAt: expect.any(Date) },
      });
      expect(mocks.createFileEntry).toHaveBeenCalledWith(expect.objectContaining({ relativePath: "b.bin" }));
      expect(mocks.purgeFileEntryVersionDirectories).toHaveBeenCalledWith("n1", ["old1"]);
    });

    it("probes the backend for a size the index does not have", async () => {
      mocks.fileEntryFindFirst.mockImplementation(async (args: { where: { relativePath: string } }) =>
        args.where.relativePath === "a.bin"
          ? { id: "f1", entryType: "FILE", relativePath: "a.bin", mimeType: null, size: null }
          : null,
      );
      mocks.copyStorageFile.mockResolvedValueOnce({ size: 512 });

      await copyWith("/api/webdav/n1/b.bin");

      expect(accessCalls().at(-1)).toMatchObject({ operation: "write", writeBytes: 512 });
      expect(mocks.streamStorageFile).not.toHaveBeenCalled();
    });

    it("releases the quota guard once the index is written", async () => {
      const guard = { allowed: true, releaseQuotaGuard: vi.fn() };
      mocks.assertStorageAccess.mockResolvedValue(guard);

      await copyWith("/api/webdav/n1/b.bin");

      expect(mocks.releaseStorageQuotaGuard).toHaveBeenCalledWith(guard);
    });

    it("releases the quota guard when publication of a staged copy fails", async () => {
      const guard = { allowed: true, releaseQuotaGuard: vi.fn() };
      mocks.assertStorageAccess.mockResolvedValue(guard);
      mocks.moveBackingObject.mockRejectedValueOnce(new Error("backend refused"));

      await expect(copyWith("/api/webdav/n1/b.bin")).rejects.toThrow("backend refused");
      expect(mocks.releaseStorageQuotaGuard).toHaveBeenCalledWith(guard);
    });

    it("rejects a collection source before checking write access", async () => {
      mocks.fileEntryFindFirst.mockResolvedValue({
        id: "d1",
        entryType: "DIRECTORY",
        relativePath: "a.bin",
        mimeType: null,
        size: null,
      });

      await expect(copyWith("/api/webdav/n1/b.bin")).rejects.toThrow(
        "backend.webdav.copyOfCollectionsIsNotSupportedCopyFiles",
      );
      expect(accessCalls().some((call) => call.operation === "write")).toBe(false);
    });

    it("honours Overwrite: F on an existing destination", async () => {
      mocks.fileEntryFindFirst.mockImplementation(async (args: { where: { relativePath: string } }) =>
        args.where.relativePath === "a.bin"
          ? { id: "f1", entryType: "FILE", relativePath: "a.bin", mimeType: null, size: BigInt(10) }
          : { id: "f2", entryType: "FILE", relativePath: "b.bin", mimeType: null, size: BigInt(5) },
      );

      await expect(
        handleWebDavCopy(
          context("a.bin"),
          new Request("https://hub.example/api/webdav/n1/a.bin", {
            method: "POST",
            headers: { destination: "/api/webdav/n1/b.bin", overwrite: "F" },
          }),
        ),
      ).rejects.toMatchObject({ message: "backend.webdav.destinationExistsAndOverwriteIsF", status: 412 });
      expect(mocks.copyStorageFile).not.toHaveBeenCalled();
    });
  });

  describe("OPTIONS", () => {
    it("advertises DAV compliance classes and the verbs the route dispatches", async () => {
      const response = await handleWebDavOptions();

      expect(response.status).toBe(204);
      expect(response.headers.get("DAV")).toBe("1");
      for (const verb of ["PROPFIND", "PUT", "DELETE", "MKCOL", "MOVE", "COPY"]) {
        expect(response.headers.get("Allow")).toContain(verb);
      }
    });
  });

  describe("GET body", () => {
    it("streams the stored bytes back with a 200", async () => {
      mocks.fileEntryFindFirst.mockResolvedValue({
        id: "f1",
        name: "a.txt",
        relativePath: "a.txt",
        entryType: "FILE",
        size: BigInt(5),
        mimeType: "text/plain",
        updatedAt: new Date("2026-04-01T00:00:00Z"),
      });
      mocks.streamStorageFile.mockResolvedValue({
        size: 5,
        stream: Readable.from([Buffer.from("hello")]),
        close: vi.fn(),
      });

      const response = await handleWebDavGetHead(context("a.txt"), "GET");

      expect(response.status).toBe(200);
      expect(await response.text()).toBe("hello");
      expect(response.headers.get("ETag")).toBe('"revision"');
      // Uploaded bytes never run as a page on the application's origin.
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(response.headers.get("Content-Security-Policy")).toBe("sandbox");
    });

    it("reports an empty GET body as zero bytes", async () => {
      mocks.fileEntryFindFirst.mockResolvedValue({ id: "empty", name: "empty.txt", relativePath: "empty.txt", entryType: "FILE", size: BigInt(0), updatedAt: new Date() });
      mocks.openRepresentation.mockResolvedValueOnce({ size: 0, etag: '"empty"', close: vi.fn(async () => {}), stream: async () => Readable.from([]) });
      const response = await handleWebDavGetHead(context("empty.txt"), "GET");
      expect(response.headers.get("Content-Length")).toBe("0");
      expect(await response.text()).toBe("");
    });

    it("sends no body for HEAD even though it reports the length", async () => {
      mocks.fileEntryFindFirst.mockResolvedValue({
        id: "f1",
        name: "a.txt",
        relativePath: "a.txt",
        entryType: "FILE",
        size: BigInt(5),
        mimeType: "text/plain",
        updatedAt: new Date(),
      });

      const response = await handleWebDavGetHead(context("a.txt"), "HEAD");

      expect(response.headers.get("Content-Length")).toBe("5");
      expect(await response.text()).toBe("");
      // No stream should have been opened at all for a HEAD with a known size.
      expect(mocks.streamStorageFile).not.toHaveBeenCalled();
    });
  });

  describe("PUT declared length", () => {
    it("rejects an oversized Content-Length before reading or authorizing", async () => {
      // Exercises the real requestContentLengthExceeds path rather than a mocked
      // rejection, because that check is what stops a 10 GB upload from being
      // buffered in memory at all.
      const actual = await vi.importActual<typeof import("@/lib/http/request-body")>(
        "@/lib/http/request-body",
      );
      mocks.readRequestBodyBuffer.mockImplementation(actual.readRequestBodyBuffer);

      const response = await handleWebDavPut(
        context("a.bin"),
        new Request("https://hub.example/api/webdav/n1/a.bin", {
          method: "PUT",
          body: "x",
          headers: { "content-length": String(100 * 1024 * 1024 + 1) },
        }),
      );

      expect(response.status).toBe(413);
      expect(mocks.writeStorageFileBuffer).not.toHaveBeenCalled();
      expect(mocks.assertStorageAccess).not.toHaveBeenCalled();
    });

    // What the proxy did to every PUT over 10 MB: the route received the first
    // megabytes, the stream ended cleanly, and the cut file was stored and
    // answered 201. A body shorter than it was declared is not the file.
    it("refuses a body that ended short of its declared length, and stores nothing", async () => {
      await expect(
        handleWebDavPut(
          context("film.mkv"),
          new Request("https://hub.example/api/webdav/n1/film.mkv", {
            method: "PUT",
            body: Buffer.alloc(1000),
            headers: { "content-length": "2000" },
          }),
        ),
      ).rejects.toMatchObject({ status: 400, message: "backend.webdav.incompleteRequestBody" });

      expect(mocks.releaseStorageQuotaGuard).toHaveBeenCalledTimes(1);
      expect(mocks.assertStorageAccess).toHaveBeenCalledTimes(1);
      expect(mocks.writeStorageFileBuffer).not.toHaveBeenCalled();
      expect(mocks.createFileEntry).not.toHaveBeenCalled();
      expect(mocks.fileEntryUpdate).not.toHaveBeenCalled();
    });

    it("stores a body that is as long as it was declared", async () => {
      mocks.fileEntryFindFirst.mockResolvedValue(null);
      mocks.createFileEntry.mockResolvedValue({ id: "f_new" });
      mocks.writeStorageFileBuffer.mockResolvedValue(undefined);

      const response = await handleWebDavPut(
        context("film.mkv"),
        new Request("https://hub.example/api/webdav/n1/film.mkv", {
          method: "PUT",
          body: Buffer.alloc(2000),
          headers: { "content-length": "2000" },
        }),
      );

      expect(response.status).toBe(201);
      expect(accessCalls().at(-1)).toMatchObject({ relativePath: "film.mkv", operation: "write", writeBytes: 2000 });
    });

    it("takes a chunked upload, which declares no length, as it arrives", async () => {
      mocks.fileEntryFindFirst.mockResolvedValue(null);
      mocks.createFileEntry.mockResolvedValue({ id: "f_new" });
      mocks.writeStorageFileBuffer.mockResolvedValue(undefined);

      const response = await handleWebDavPut(
        context("notes.txt"),
        new Request("https://hub.example/api/webdav/n1/notes.txt", { method: "PUT", body: Buffer.alloc(321) }),
      );

      expect(response.status).toBe(201);
      expect(accessCalls().at(-1)).toMatchObject({ writeBytes: 321 });
    });
  });

  describe("MKCOL", () => {
    // RFC 4918 §9.3.1. Clients tell the two apart: 405 is "already there"
    // (a sync client that creates its folders on every run goes on), 409 is
    // "an intermediate collection is missing".
    it.each(["DIRECTORY", "FILE"])("answers 405, not 409, when a %s is already at the path", async (entryType) => {
      mocks.fileEntryFindFirst.mockResolvedValue({ id: "e1", entryType, relativePath: "photos" });

      const response = await handleWebDavMkcol(context("photos"));

      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toContain("PROPFIND");
      expect(response.headers.get("Allow")).not.toContain("MKCOL");
      expect(mocks.createManagedFolder).not.toHaveBeenCalled();
      expect(mocks.createFileEntry).not.toHaveBeenCalled();
    });

    it("creates a collection that is not there yet", async () => {
      mocks.fileEntryFindFirst.mockResolvedValue(null);
      mocks.createManagedFolder.mockResolvedValue({ created: true });
      mocks.createFileEntry.mockResolvedValue({ id: "d_new" });

      const response = await handleWebDavMkcol(context("photos"));

      expect(response.status).toBe(201);
      expect(response.headers.get("Location")).toBe("/api/webdav/n1/photos/");
      expect(mocks.createFileEntry).toHaveBeenCalledWith(expect.objectContaining({ entryType: "DIRECTORY", relativePath: "photos" }));
    });
  });

  describe("COPY over an existing destination", () => {
    it("updates the destination entry instead of colliding on a new one", async () => {
      mocks.fileEntryFindFirst.mockImplementation(async (args: { where: { relativePath: string } }) =>
        args.where.relativePath === "src.txt"
          ? {
              id: "src1",
              name: "src.txt",
              relativePath: "src.txt",
              entryType: "FILE",
              size: BigInt(5),
              mimeType: "text/plain",
              updatedAt: new Date(),
            }
          : {
              id: "dst1",
              name: "dst.txt",
              relativePath: "dst.txt",
              entryType: "FILE",
              size: BigInt(1),
              mimeType: "text/plain",
              updatedAt: new Date(),
            },
      );
      mocks.copyStorageFile.mockResolvedValue({ size: 5 });
      mocks.fileEntryUpdate.mockResolvedValue({ id: "dst1" });
      mocks.snapshotFileVersionBeforeOverwrite.mockResolvedValue(undefined);

      const response = await handleWebDavCopy(
        context("src.txt"),
        new Request("https://hub.example/api/webdav/n1/src.txt", {
          method: "POST",
          headers: { destination: "/api/webdav/n1/dst.txt", overwrite: "T" },
        }),
      );

      expect(response.status).toBe(204);
      expect(mocks.copyStorageFile).toHaveBeenCalledWith(expect.anything(), "src.txt", expect.stringMatching(/\.staged$/), false);
      expect(mocks.moveBackingObject).toHaveBeenCalledWith(expect.objectContaining({ newRelativePath: "dst.txt" }));
      // A second FileEntry on the same relativePath would violate the unique index.
      expect(mocks.createFileEntry).not.toHaveBeenCalled();
      expect(mocks.fileEntryUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "dst1" },
          data: expect.objectContaining({
            size: BigInt(5),
            entryType: "FILE",
            isDeleted: false,
          }),
        }),
      );
      // The bytes being replaced have to be recoverable.
      expect(mocks.snapshotFileVersionBeforeOverwrite).toHaveBeenCalled();
    });
  });

  describe("MOVE rollback", () => {
    it("renames the object back when the index transaction fails", async () => {
      mocks.fileEntryFindFirst.mockImplementation(async (args: { where: { relativePath: string } }) =>
        args.where.relativePath === "src.txt"
          ? { id: "src1", entryType: "FILE", relativePath: "src.txt" }
          : null,
      );
      mocks.transaction.mockRejectedValue(new Error("index unavailable"));

      await expect(
        handleWebDavMove(
          context("src.txt"),
          new Request("https://hub.example/api/webdav/n1/src.txt", {
            method: "POST",
            headers: { destination: "/api/webdav/n1/dst.txt" },
          }),
        ),
      ).rejects.toThrow("index unavailable");

      // Without the compensating rename the file would exist at dst.txt while the
      // index still pointed at src.txt — invisible to every later request.
      expect(mocks.renameBackingObject).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ oldRelativePath: "src.txt", newRelativePath: "dst.txt" }),
      );
      expect(mocks.moveBackingObject).toHaveBeenCalledWith(
        expect.objectContaining({ oldRelativePath: "dst.txt", newRelativePath: "src.txt" }),
      );
      expect(mocks.lockStorageFileOverwrite).toHaveBeenCalledWith("n1", "dst.txt", "src.txt");
    });

    it("refuses a changed source after acquiring the overwrite locks", async () => {
      mocks.fileEntryFindFirst
        .mockResolvedValueOnce({ id: "old", entryType: "FILE", relativePath: "src.txt", size: BigInt(1) })
        .mockResolvedValueOnce({ id: "replacement", entryType: "FILE", relativePath: "src.txt", size: BigInt(10) });
      const ctx = context("src.txt");
      await expect(handleWebDavMove(ctx, new Request(ctx.requestUrl, {
        headers: { destination: "/api/webdav/n1/dst.txt" },
      }))).rejects.toMatchObject({ status: 409 });
      expect(mocks.renameBackingObject).not.toHaveBeenCalled();
      expect(mocks.transaction).not.toHaveBeenCalled();
    });

    it("leaves staged bytes recoverable when the first move fails and the destination is occupied", async () => {
      mocks.fileEntryFindFirst.mockImplementation(async ({ where }: { where: { relativePath: string } }) => ({
        id: where.relativePath, entryType: "FILE", relativePath: where.relativePath,
      }));
      mocks.renameBackingObject.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("connection lost"));
      mocks.statBackingObject.mockResolvedValueOnce({ size: 2, lastModifiedMs: 1 });
      const ctx = context("src.txt");
      await expect(handleWebDavMove(ctx, new Request(ctx.requestUrl, {
        headers: { destination: "/api/webdav/n1/dst.txt" },
      }))).rejects.toThrow("connection lost");
      expect(mocks.statBackingObject).toHaveBeenCalledWith(expect.objectContaining({ relativePath: "dst.txt" }));
      expect(mocks.renameBackingObject).toHaveBeenCalledTimes(2);
      expect(mocks.moveBackingObject).not.toHaveBeenCalled();
      expect(mocks.logError).toHaveBeenCalledWith("WebDAV MOVE rollback failed", expect.objectContaining({
        destPath: "dst.txt", stagedDestPath: expect.stringContaining(".staged"),
      }));
    });

    it.each(["AGENT", "SFTP"])("preserves the moved bytes after an index failure on Agent-only %s", async (driver) => {
      mocks.storageNodeFindFirst.mockResolvedValue({
        id: "n1", driver, basePath: "/data", teamId: "t", server: {
          id: "s", teamId: "t", host: "host", port: 22, username: "user", operatingSystem: "LINUX",
          connectionType: "PASSWORD", password: null, managementMode: "AGENT",
        },
      });
      mocks.fileEntryFindFirst.mockImplementation(async ({ where }: { where: { relativePath: string } }) =>
        where.relativePath === "src.txt" ? { id: "src", entryType: "FILE", relativePath: "src.txt" } : null,
      );
      mocks.transaction.mockRejectedValue(new Error("index unavailable"));
      const ctx = context("src.txt");
      await expect(handleWebDavMove(ctx, new Request(ctx.requestUrl, {
        headers: { destination: "/api/webdav/n1/dst.txt" },
      }))).rejects.toThrow("index unavailable");
      expect(mocks.moveBackingObject).toHaveBeenCalledWith(expect.objectContaining({ oldRelativePath: "dst.txt", newRelativePath: "src.txt" }));
    });

    it("keeps all three files for recovery when another writer takes the source path", async () => {
      mocks.fileEntryFindFirst.mockImplementation(async (args: { where: { relativePath: string } }) => ({
        id: args.where.relativePath, entryType: "FILE", relativePath: args.where.relativePath,
      }));
      mocks.transaction.mockRejectedValue(new Error("index unavailable"));
      mocks.statBackingObject.mockResolvedValueOnce({ size: 10, lastModifiedMs: 1 });

      const ctx = context("src.txt");
      await expect(handleWebDavMove(ctx, new Request(ctx.requestUrl, {
        headers: { destination: "/api/webdav/n1/dst.txt" },
      }))).rejects.toThrow("index unavailable");

      expect(mocks.statBackingObject).toHaveBeenCalledWith(expect.objectContaining({ relativePath: "src.txt" }));
      expect(mocks.renameBackingObject).toHaveBeenCalledTimes(2);
      expect(mocks.moveBackingObject).not.toHaveBeenCalled();
      expect(mocks.deleteBackingObject).not.toHaveBeenCalled();
      expect(mocks.logError).toHaveBeenCalledWith("WebDAV MOVE rollback failed", expect.objectContaining({
        sourcePath: "src.txt", destPath: "dst.txt", stagedDestPath: expect.stringContaining(".staged"),
      }));
    });
  });
});
