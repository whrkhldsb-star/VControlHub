import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  requireApiPermissionMock,
  assertStorageAccessMock,
  prismaMock,
  createFileEntryMock,
  syncLocalDirectoryEntriesMock,
} = vi.hoisted(() => ({
  requireApiPermissionMock: vi.fn(),
  assertStorageAccessMock: vi.fn(),
  prismaMock: {
    // The node by id answers as the scoped lookup does: the one node of each test.
    storageNode: { findFirst: vi.fn(), findUnique: vi.fn((args: unknown): unknown => prismaMock.storageNode.findFirst(args)) },
    job: { findUnique: vi.fn(), upsert: vi.fn(), update: vi.fn(), deleteMany: vi.fn() },
    fileEntry: { findFirst: vi.fn(), findMany: vi.fn() },
  },
  createFileEntryMock: vi.fn(),
  syncLocalDirectoryEntriesMock: vi.fn(async (_input: { relativePath?: string }) => ({ synced: 0, created: 0, updated: 0, deleted: 0, errors: [] as string[] })),
}));
const parking = vi.hoisted(() => ({ canStepAside: false, steppedAside: false }));
vi.mock("@/lib/storage/recycled-parking", () => ({
  parkRecycledOccupant: vi.fn(async () => (parking.steppedAside = parking.canStepAside)),
}));

import { auditUserAction } from "@/lib/auth/audit-log";
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: vi.fn() }));
vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: requireApiPermissionMock,
}));
vi.mock("@/lib/storage", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/storage")>(),
  assertStorageAccess: assertStorageAccessMock,
  lockStorageWriteAccess: assertStorageAccessMock,
  releaseStorageQuotaGuard: vi.fn(async () => undefined),
  createFileEntry: createFileEntryMock,
  syncLocalDirectoryEntries: syncLocalDirectoryEntriesMock,
}));
vi.mock("@/lib/concurrency/advisory-lock", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/concurrency/advisory-lock")>(), acquireAdvisoryLock: async () => async () => {}, tryAcquireAdvisoryLock: async () => async () => {} }));
vi.mock("@/lib/db", () => ({ prisma: prismaMock }));
vi.mock("@/lib/http/rate-limit-presets", () => ({
  GENERAL_WRITE_LIMIT: { windowMs: 1, max: 5 },
  withRateLimit: () => ({ allowed: true }),
  rateLimitResponse: () => new Response(null, { status: 429 }),
}));

import { zipFixture } from "@/lib/storage/__tests__/archive-fixtures";
import { POST } from "../route";

let tempDir: string;

async function createTarGz() {
  tempDir = await mkdtemp(path.join(os.tmpdir(), "vch-extract-"));
  await writeFile(path.join(tempDir, "hello.txt"), "hello");
  const archivePath = path.join(tempDir, "backup.tar.gz");
  const { execFile } = await import("node:child_process");
  const { resolveLocalTarBinary } = await import("@/lib/runtime/tar-binary");
  await new Promise<void>((resolve, reject) => {
    execFile(
      resolveLocalTarBinary(),
      ["-czf", archivePath, "-C", tempDir, "hello.txt"],
      (error) => (error ? reject(error) : resolve()),
    );
  });
}

async function createGz() {
  tempDir = await mkdtemp(path.join(os.tmpdir(), "vch-extract-gz-"));
  // Build the fixture with zlib so the test does not depend on a gzip binary.
  await writeFile(
    path.join(tempDir, "notes.txt.gz"),
    gzipSync(Buffer.from("hello gzip", "utf8")),
  );
}

describe("POST /api/files/extract", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const journal = new Map<string, unknown>();
    prismaMock.job.findUnique.mockImplementation(({ where }) => journal.get(where.id) ?? null);
    prismaMock.job.upsert.mockImplementation(({ create }) => journal.set(create.id, create));
    prismaMock.job.deleteMany.mockImplementation(({ where }) => journal.delete(where.id));
    requireApiPermissionMock.mockResolvedValue({
      session: { userId: "u_1", username: "admin", roles: ["admin"] },
    });
    assertStorageAccessMock.mockResolvedValue({ allowed: true });
    prismaMock.fileEntry.findFirst.mockResolvedValue(null);
    prismaMock.fileEntry.findMany.mockResolvedValue([]);

    createFileEntryMock.mockResolvedValue({ id: "entry_1" });
  });

  afterEach(async () => {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    tempDir = "";
  });

  function extractRequest(remotePath: string) {
    return new NextRequest("https://app.example.test/api/files/extract", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ serverId: "node_1", remotePath, driver: "LOCAL", name: path.posix.basename(remotePath) }),
    });
  }

  function localNode() {
    prismaMock.storageNode.findFirst.mockResolvedValue({ id: "node_1", name: "local", driver: "LOCAL", basePath: tempDir, teamId: "team" });
  }

  it("closes the counted gzip handle when quota admission throws", async () => {
    await createGz();
    localNode();
    const files = await import("@/lib/storage");
    const handle = await files.openManagedLocalFile(tempDir, "notes.txt.gz");
    const opened = vi.spyOn(files, "openManagedLocalFile").mockResolvedValueOnce(handle);
    try {
      assertStorageAccessMock.mockImplementation(async input => {
        if (input.writeBytes !== undefined) throw new Error("admission failed");
        return { allowed: true };
      });
      const response = await POST(extractRequest("notes.txt.gz"));
      expect(response.ok).toBe(false);
      expect(opened).toHaveBeenCalled();
      expect(handle.fd).toBe(-1);
    } finally { opened.mockRestore(); await handle.close(); }
  });

  it("does not unpack an archive that is in the recycle bin into visible files", async () => {
    await createTarGz();
    localNode();
    // The archive itself, or the folder it sits in, was deleted; the bytes are still on disk.
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ id: "deleted-archive" });

    const response = await POST(extractRequest("backup.tar.gz"));

    expect(response.status).toBe(404);
    await expect(readFile(path.join(tempDir, "backup", "hello.txt"), "utf8")).rejects.toThrow();
  });

  it("respects the recycled index for the actual folder name chosen to publish a ZIP", async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "vch-extract-recycle-"));
    await mkdir(path.join(tempDir, "site"));
    await writeFile(path.join(tempDir, "bundle.zip"), zipFixture([{ name: "site/index.html", data: "hello" }]));
    localNode();
    prismaMock.fileEntry.findFirst.mockImplementation(({ where }) =>
      where.isDeleted && where.relativePath.in.includes("site (2)") ? { id: "deleted-dir" } : null,
    );

    const response = await POST(extractRequest("bundle.zip"));

    expect(response.status).toBe(409);
    expect((await readdir(tempDir)).sort()).toEqual(["bundle.zip", "site"]);
    expect(syncLocalDirectoryEntriesMock).not.toHaveBeenCalled();
  });

  function recycledAtOutput() {
    prismaMock.fileEntry.findFirst.mockImplementation(({ where }) => {
      const paths = typeof where.relativePath === "string" ? [where.relativePath] : where.relativePath?.in ?? [];
      return !parking.steppedAside && where.isDeleted && paths.includes("notes.txt") ? { id: "deleted-file", relativePath: "notes.txt" } : null;
    });
  }

  it("[P2-1] refuses gunzip when a recycled file at its output cannot make room", async () => {
    await createGz();
    localNode();
    Object.assign(parking, { canStepAside: false, steppedAside: false });
    recycledAtOutput();

    const response = await POST(extractRequest("notes.txt.gz"));

    expect(response.status).toBe(409);
    expect(await readdir(tempDir)).toEqual(["notes.txt.gz"]);
    expect(createFileEntryMock).not.toHaveBeenCalled();
  });

  it("[P2-1] lets a recycled file at the gunzip output step aside and writes the output in its place", async () => {
    await createGz();
    localNode();
    Object.assign(parking, { canStepAside: true, steppedAside: false });
    recycledAtOutput();

    const response = await POST(extractRequest("notes.txt.gz"));

    expect(response.status).toBe(200);
    expect(parking.steppedAside).toBe(true);
    expect(createFileEntryMock).toHaveBeenCalledWith(expect.objectContaining({ relativePath: "notes.txt" }));
  });

  it("extracts a .tar.gz into a new folder named after it and indexes it (it used to be refused)", async () => {
    await createTarGz();
    localNode();

    prismaMock.fileEntry.findMany.mockResolvedValueOnce([
      { relativePath: "backup", entryType: "DIRECTORY" },
      { relativePath: "backup/hello.txt", entryType: "FILE", size: BigInt(5) },
    ]);
    const response = await POST(extractRequest("backup.tar.gz"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ folder: "backup", files: 1, directories: 1, skipped: 0 });
    expect(auditUserAction).toHaveBeenCalledWith("u_1", "storage.archive_extract", {
      storageNodeId: "node_1", archivePath: "backup.tar.gz", destinationPath: "backup", entryCount: 2,
    }, "INFO", "team");
    expect(await readFile(path.join(tempDir, "backup", "hello.txt"), "utf8")).toBe("hello");
    expect(assertStorageAccessMock).toHaveBeenCalledWith({
      session: { userId: "u_1", username: "admin", roles: ["admin"] },
      storageNodeId: "node_1",
      relativePath: "backup.tar.gz",
      operation: "read",
    });
    // Admitted against the grant and quota by its expanded size.
    expect(assertStorageAccessMock).toHaveBeenCalledWith({
      session: { userId: "u_1", username: "admin", roles: ["admin"] },
      storageNodeId: "node_1",
      relativePath: "backup",
      operation: "write",
      writeMembers: [{ relativePath: "backup", size: null }, { relativePath: "backup/hello.txt", size: 5 }],
      writeBytes: 5,
      largestFileBytes: 5,
    });
    expect(syncLocalDirectoryEntriesMock.mock.calls.map(([input]) => input.relativePath)).toEqual([undefined, "backup"]);
  });

  it("extracts a ZIP whose single top folder becomes the new folder, inside the archive's folder", async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "vch-extract-zip-"));
    await mkdir(path.join(tempDir, "downloads"));
    await writeFile(path.join(tempDir, "downloads", "site.zip"), zipFixture([
      { name: "site/", directory: true },
      { name: "site/css/app.css", data: "body{}", deflate: true },
      { name: "site/index.html", data: "<h1>hi</h1>" },
      { name: "site/link", data: "/etc/passwd", symlink: true },
    ]));
    localNode();

    prismaMock.fileEntry.findMany.mockResolvedValueOnce([
      { relativePath: "downloads/site", entryType: "DIRECTORY" },
      { relativePath: "downloads/site/css", entryType: "DIRECTORY" },
      { relativePath: "downloads/site/css/app.css", entryType: "FILE", size: BigInt(6) },
      { relativePath: "downloads/site/index.html", entryType: "FILE", size: BigInt(11) },
    ]);
    const response = await POST(extractRequest("downloads/site.zip"));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ folder: "downloads/site", files: 2, directories: 2, skipped: 1 });
    expect(body.message).toContain("site");
    expect(await readFile(path.join(tempDir, "downloads", "site", "css", "app.css"), "utf8")).toBe("body{}");
    expect(syncLocalDirectoryEntriesMock.mock.calls.map(([input]) => input.relativePath)).toEqual(["downloads", "downloads/site", "downloads/site/css"]);
  });

  it("reports reconciliation when a sync skips a published member without an error", async () => {
    await createTarGz();
    localNode();
    prismaMock.fileEntry.findMany.mockResolvedValueOnce([{ relativePath: "backup", entryType: "DIRECTORY" }]);
    const response = await POST(extractRequest("backup.tar.gz"));
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ folder: "backup", indexStatus: "reconciliation_required" });
    expect(await readFile(path.join(tempDir, "backup/hello.txt"), "utf8")).toBe("hello");
  });

  it("refuses an archive with a traversal path and writes nothing", async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "vch-extract-evil-"));
    await writeFile(path.join(tempDir, "evil.zip"), zipFixture([{ name: "../outside.txt", data: "pwned" }]));
    localNode();

    const response = await POST(extractRequest("evil.zip"));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining("../outside.txt") });
    expect(await readdir(tempDir)).toEqual(["evil.zip"]);
    expect(syncLocalDirectoryEntriesMock).not.toHaveBeenCalled();
  });

  it.each([false, true])("resumes a published extraction only for its own directory (replacement=%s)", async replaced => {
    await createTarGz();
    localNode();
    syncLocalDirectoryEntriesMock.mockRejectedValueOnce(new Error("index offline"));
    expect((await POST(extractRequest("backup.tar.gz"))).status).toBe(500);
    const folder = replaced ? "backup (2)" : "backup";
    if (replaced) {
      await rename(path.join(tempDir, "backup"), path.join(tempDir, "moved"));
      await mkdir(path.join(tempDir, "backup"));
      await writeFile(path.join(tempDir, "backup/hello.txt"), "other");
    }
    prismaMock.fileEntry.findMany.mockResolvedValueOnce([{ relativePath: folder, entryType: "DIRECTORY" },
      { relativePath: folder + "/hello.txt", entryType: "FILE", size: BigInt(5) }]);
    const retry = await POST(extractRequest("backup.tar.gz"));
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ folder });
    expect(prismaMock.job.upsert).toHaveBeenCalledTimes(replaced ? 2 : 1);
    expect(prismaMock.job.deleteMany).toHaveBeenCalledTimes(1);
    expect(await readFile(path.join(tempDir, "backup/hello.txt"), "utf8")).toBe(replaced ? "other" : "hello");
  });

  it("names the formats it can extract when given another", async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "vch-extract-7z-"));
    await writeFile(path.join(tempDir, "bundle.7z"), Buffer.from("7z"));
    localNode();

    const response = await POST(extractRequest("bundle.7z"));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining(".tar.gz") });
  });

  it("rejects an SFTP node even when the client claims it is local", async () => {
    prismaMock.storageNode.findFirst.mockResolvedValue({
      id: "node_sftp",
      name: "remote",
      driver: "SFTP",
      basePath: "/",
    });

    const response = await POST(
      new NextRequest("https://app.example.test/api/files/extract", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          storageNodeId: "node_sftp",
          relativePath: "etc/passwd",
          driver: "LOCAL",
          name: "passwd.gz",
        }),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "Only local storage node archive extraction is supported",
    });
    expect(assertStorageAccessMock).not.toHaveBeenCalled();
    expect(createFileEntryMock).not.toHaveBeenCalled();
  });

  it("indexes the extracted .gz output after the real file is created", async () => {
    await createGz();
    prismaMock.storageNode.findFirst.mockResolvedValue({
      id: "node_1",
      name: "local",
      driver: "LOCAL",
      basePath: tempDir,
    });

    const response = await POST(
      new NextRequest("https://app.example.test/api/files/extract", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          storageNodeId: "node_1",
          remotePath: "notes.txt.gz",
          driver: "LOCAL",
          name: "notes.txt.gz",
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(createFileEntryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        storageNodeId: "node_1",
        name: "notes.txt",
        entryType: "FILE",
        relativePath: "notes.txt",
        size: 10,
      }),
    );
  });

  it("admits the .gz output by its decompressed size and refuses when the grant rejects it", async () => {
    await createGz();
    prismaMock.storageNode.findFirst.mockResolvedValue({
      id: "node_1",
      name: "local",
      driver: "LOCAL",
      basePath: tempDir,
    });
    assertStorageAccessMock.mockImplementation(async (input: { writeBytes?: number | null }) =>
      input.writeBytes === undefined ? { allowed: true } : { allowed: false, reason: "quota_exceeded" },
    );

    const response = await POST(
      new NextRequest("https://app.example.test/api/files/extract", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          storageNodeId: "node_1",
          remotePath: "notes.txt.gz",
          driver: "LOCAL",
          name: "notes.txt.gz",
        }),
      }),
    );

    expect(response.status).toBe(403);
    expect(assertStorageAccessMock).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "write", relativePath: "notes.txt", writeBytes: 10 }),
    );
    expect(createFileEntryMock).not.toHaveBeenCalled();
    await expect(import("node:fs/promises").then((fs) => fs.access(path.join(tempDir, "notes.txt")))).rejects.toThrow();
  });

  it("extracts a multi-member .gz admitted by its real size", async () => {
    // Two members: the trailer (last member) says 4 bytes, the real output is
    // 4 KiB + 4. The output used to be capped at the trailer and refused (413);
    // it is admitted by the counted size and written whole.
    tempDir = await mkdtemp(path.join(os.tmpdir(), "vch-extract-gz-multi-"));
    await writeFile(
      path.join(tempDir, "notes.txt.gz"),
      Buffer.concat([gzipSync(Buffer.alloc(4096, 97)), gzipSync(Buffer.from("tail", "utf8"))]),
    );
    prismaMock.storageNode.findFirst.mockResolvedValue({ id: "node_1", name: "local", driver: "LOCAL", basePath: tempDir });

    const response = await POST(
      new NextRequest("https://app.example.test/api/files/extract", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ storageNodeId: "node_1", remotePath: "notes.txt.gz", driver: "LOCAL", name: "notes.txt.gz" }),
      }),
    );

    expect(assertStorageAccessMock).toHaveBeenCalledWith(expect.objectContaining({ operation: "write", writeBytes: 4100 }));
    expect(response.status).toBe(200);
    expect(createFileEntryMock).toHaveBeenCalledWith(expect.objectContaining({ relativePath: "notes.txt", size: 4100 }));
    expect((await import("node:fs/promises").then((fs) => fs.readFile(path.join(tempDir, "notes.txt")))).length).toBe(4100);
  });

  it("leaves another request's output alone when it got there first", async () => {
    // Both passed the "not there yet" check; the other one finished first.
    // The late one overwrote its file, failed to index and deleted it.
    await createGz();
    prismaMock.storageNode.findFirst.mockResolvedValue({ id: "node_1", name: "local", driver: "LOCAL", basePath: tempDir });
    const fsPromises = (await import("node:fs/promises")).default;
    const output = path.join(tempDir, "notes.txt");
    const realAccess = fsPromises.access.bind(fsPromises);
    const access = vi.spyOn(fsPromises, "access").mockImplementation(async (target, mode) => {
      if (String(target) === output) {
        await writeFile(output, "the other request's output");
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      return realAccess(target, mode);
    });
    // What the late request met under the old code: the other one's index.
    createFileEntryMock.mockRejectedValue(new Error("an active index already exists"));
    try {
      const response = await POST(
        new NextRequest("https://app.example.test/api/files/extract", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ storageNodeId: "node_1", remotePath: "notes.txt.gz", driver: "LOCAL", name: "notes.txt.gz" }),
        }),
      );
      expect(response.status).toBe(409);
      expect(await fsPromises.readFile(output, "utf8")).toBe("the other request's output");
    } finally {
      access.mockRestore();
      createFileEntryMock.mockReset();
    }
  });

  it("refuses .gz extraction when the output path already has an active index", async () => {
    await createGz();
    prismaMock.storageNode.findFirst.mockResolvedValue({
      id: "node_1",
      name: "local",
      driver: "LOCAL",
      basePath: tempDir,
    });
    prismaMock.fileEntry.findFirst.mockImplementation(({ where }) =>
      where.storageNodeId === "node_1" && where.relativePath === "notes.txt" && where.isDeleted === false
        ? { id: "existing" } : null,
    );

    const response = await POST(
      new NextRequest("https://app.example.test/api/files/extract", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          storageNodeId: "node_1",
          remotePath: "notes.txt.gz",
          driver: "LOCAL",
          name: "notes.txt.gz",
        }),
      }),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: "Target file /notes.txt already exists",
    });
    expect(createFileEntryMock).not.toHaveBeenCalled();
  });

  it("rejects extraction when the caller can read the archive but cannot write the target directory", async () => {
    await createGz();
    prismaMock.storageNode.findFirst.mockResolvedValue({
      id: "node_1",
      name: "local",
      driver: "LOCAL",
      basePath: tempDir,
    });
    assertStorageAccessMock
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce({
        allowed: false,
        reason: "no_access",
      });

    const response = await POST(
      new NextRequest("https://app.example.test/api/files/extract", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          storageNodeId: "node_1",
          remotePath: "notes.txt.gz",
          driver: "LOCAL",
          name: "notes.txt.gz",
        }),
      }),
    );

    expect(response.status).toBe(403);
    // Denials surface the localized copy for the reason code, not the raw
    // reason string.
    await expect(response.json()).resolves.toMatchObject({
      error: expect.any(String),
    });
    expect(createFileEntryMock).not.toHaveBeenCalled();
  });

  it("keeps a gzip output claimed by an active index while handling an insert conflict", async () => {
    await createGz();
    localNode();
    createFileEntryMock.mockImplementationOnce(async () => {
      prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ id: "sync-winner" });
      throw new Error("insert conflict");
    });
    const response = await POST(extractRequest("notes.txt.gz"));
    expect(response.ok).toBe(false);
    expect(await readFile(path.join(tempDir, "notes.txt"), "utf8")).toBe("hello gzip");
  });

  it("reports an inventory failure after archive publication", async () => {
    await createTarGz();
    localNode();
    syncLocalDirectoryEntriesMock.mockResolvedValueOnce({ synced: 0, created: 0, updated: 0, deleted: 0, errors: ["index unavailable"] });
    const response = await POST(extractRequest("backup.tar.gz"));
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ folder: "backup", indexStatus: "reconciliation_required" });
    expect(await readFile(path.join(tempDir, "backup", "hello.txt"), "utf8")).toBe("hello");
  });

  it("cleans up the extracted .gz output when indexing fails", async () => {
    await createGz();
    prismaMock.storageNode.findFirst.mockResolvedValue({
      id: "node_1",
      name: "local",
      driver: "LOCAL",
      basePath: tempDir,
    });
    createFileEntryMock.mockRejectedValueOnce(new Error("索引写入失败"));

    const response = await POST(
      new NextRequest("https://app.example.test/api/files/extract", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          storageNodeId: "node_1",
          remotePath: "notes.txt.gz",
          driver: "LOCAL",
          name: "notes.txt.gz",
        }),
      }),
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("索引写入失败"),
    });
    await expect(
      import("node:fs/promises").then((fs) =>
        fs.access(path.join(tempDir, "notes.txt")),
      ),
    ).rejects.toThrow();
  });

  it("recovers the published gzip inode when the index cannot be queried after a failed insert", async () => {
    await createGz();
    localNode();
    createFileEntryMock.mockImplementationOnce(async () => {
      prismaMock.fileEntry.findFirst.mockRejectedValueOnce(new Error("connection lost"));
      throw new Error("insert unavailable");
    });
    expect((await POST(extractRequest("notes.txt.gz"))).status).toBe(500);
    expect(await readFile(path.join(tempDir, "notes.txt"), "utf8")).toBe("hello gzip");
    expect((await POST(extractRequest("notes.txt.gz"))).status).toBe(200);
    expect(prismaMock.job.upsert).toHaveBeenCalledTimes(1);
    expect(createFileEntryMock).toHaveBeenCalledTimes(2);
    expect(prismaMock.job.deleteMany).toHaveBeenCalledTimes(1);
  });

  it("destroys the pipeline with a typed 413 once decompressed output crosses the cap", async () => {
    const { GunzipOutputLimiter, MAX_GUNZIP_OUTPUT_BYTES } = await import("@/lib/storage");
    expect(MAX_GUNZIP_OUTPUT_BYTES).toBe(1024 * 1024 * 1024);

    // The route wires this Transform between gunzip and the output file; a
    // 1 GiB budget cannot be exercised end-to-end in a unit test, so drive
    // the limiter directly with a tiny budget and assert the fail semantics.
    const passed: Buffer[] = [];
    const failure = new Promise<unknown>((resolve) => {
      const limiter = new GunzipOutputLimiter(1024, "解压输出过大");
      limiter.on("data", (chunk: Buffer) => passed.push(chunk));
      limiter.on("error", resolve);
      limiter.write(Buffer.alloc(512));
      limiter.write(Buffer.alloc(512));
      limiter.write(Buffer.alloc(512));
      limiter.end();
    });
    const error = await failure;
    expect(error).toBeInstanceOf(Error);
    expect((error as { status?: number }).status).toBe(413);
    expect((error as { message?: string }).message).toBe("解压输出过大");
    // The first 1024 bytes flowed before the third write crossed the cap.
    expect(passed.reduce((total, chunk) => total + chunk.length, 0)).toBe(1024);
  });
});
