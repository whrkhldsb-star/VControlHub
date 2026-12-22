import fs, { access, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { resolveLocalTarBinary } from "@/lib/runtime/tar-binary";
import { extractArchive, listArchive, planExtraction } from "@/lib/storage";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  requireApiPermissionMock,
  assertStorageAccessMock,
  getStorageWriteCapacityMock,
  largestAllowedWriteMock,
  releaseStorageQuotaGuardMock,
  prismaMock,
  createFileEntryMock,
} = vi.hoisted(() => ({
  requireApiPermissionMock: vi.fn(),
  assertStorageAccessMock: vi.fn(),
  getStorageWriteCapacityMock: vi.fn<() => Promise<{ remainingBytes: bigint | null; maxFileBytes: bigint | null }>>(async () => ({ remainingBytes: null, maxFileBytes: null })),
  largestAllowedWriteMock: vi.fn<(cap?: { remainingBytes: bigint | null; maxFileBytes: bigint | null }) => bigint | null>(() => null),
  releaseStorageQuotaGuardMock: vi.fn(async () => undefined),
  prismaMock: {
    storageNode: { findFirst: vi.fn() },
    fileEntry: { findFirst: vi.fn(), findMany: vi.fn() },
  },
  createFileEntryMock: vi.fn(),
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
  getStorageWriteCapacity: getStorageWriteCapacityMock,
  largestAllowedWrite: largestAllowedWriteMock,
  releaseStorageQuotaGuard: releaseStorageQuotaGuardMock,
  createFileEntry: createFileEntryMock,
}));
vi.mock("@/lib/db", () => ({ prisma: prismaMock }));
vi.mock("@/lib/http/rate-limit-presets", () => ({
  GENERAL_WRITE_LIMIT: { windowMs: 1, max: 5 },
  withRateLimit: () => ({ allowed: true }),
  rateLimitResponse: () => new Response(null, { status: 429 }),
}));

import { POST } from "../route";

let tempDir = "";
const session = { userId: "u_1", username: "admin", roles: ["admin"] };

async function setupLocalNode() {
  tempDir = await mkdtemp(path.join(os.tmpdir(), "vch-compress-"));
  await mkdir(path.join(tempDir, "docs"), { recursive: true });
  await writeFile(path.join(tempDir, "docs", "a.txt"), "alpha");
  await writeFile(path.join(tempDir, "docs", "b.txt"), "beta");
  prismaMock.storageNode.findFirst.mockResolvedValue({
    id: "node_1",
    teamId: "team",
    driver: "LOCAL",
    basePath: tempDir,
  });
}

function request(body: unknown) {
  return POST(
    new NextRequest("https://app.example.test/api/files/compress", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

describe("POST /api/files/compress", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValue({ session });
    assertStorageAccessMock.mockResolvedValue({ allowed: true });
    getStorageWriteCapacityMock.mockResolvedValue({ remainingBytes: null, maxFileBytes: null });
    largestAllowedWriteMock.mockReturnValue(null);
    prismaMock.fileEntry.findFirst.mockResolvedValue(null);
    prismaMock.fileEntry.findMany.mockResolvedValue([]);
    createFileEntryMock.mockResolvedValue({ id: "entry_1" });
  });

  afterEach(async () => {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    tempDir = "";
  });

  it("round-trips Chinese folders and filenames, including an ASCII file under a Chinese parent", async () => {
    await setupLocalNode();
    const basePath = path.join(tempDir, "本机存储");
    const parentDir = path.join(basePath, "归档");
    await mkdir(path.join(parentDir, "行程"), { recursive: true });
    await writeFile(path.join(parentDir, "行程", "车票 🧳.txt"), "二等座");
    await writeFile(path.join(parentDir, "copy.txt"), "copy");
    prismaMock.storageNode.findFirst.mockResolvedValue({ id: "node_1", driver: "LOCAL", basePath });

    const response = await request({
      storageNodeId: "node_1", relativePaths: ["归档/行程", "归档/copy.txt"], targetDir: "归档", outputName: "出行资料",
    });
    expect(response.status).toBe(200);
    const archiveName = "出行资料.tar.gz";
    const filePath = path.join(parentDir, archiveName);
    const entries = await listArchive(filePath, "tar.gz");
    expect(entries.map(entry => entry.name).sort()).toEqual(["归档/copy.txt", "归档/行程", "归档/行程/车票 🧳.txt"]);
    const plan = await planExtraction(filePath, "tar.gz");
    const { folderName } = await extractArchive({ filePath, kind: "tar.gz", archiveName, parentDir, plan });
    expect(await fs.readFile(path.join(parentDir, folderName, "行程", "车票 🧳.txt"), "utf8")).toBe("二等座");
    expect(await fs.readFile(path.join(parentDir, folderName, "copy.txt"), "utf8")).toBe("copy");
  }, 60_000); // Includes the Windows handle checks for both packing and extraction.

  it("leaves files in the recycle bin out of the archive, and refuses a deleted input", async () => {
    // Deleting only marks the index; b.txt is still on disk and used to come back inside the new archive.
    await setupLocalNode();
    prismaMock.fileEntry.findMany.mockResolvedValue([{ relativePath: "docs/b.txt" }]);

    const response = await request({ storageNodeId: "node_1", relativePaths: ["docs"], targetDir: ".", outputName: "folder" });

    expect(response.status).toBe(200);
    const listing = await new Promise<string>((resolve, reject) => {
      execFile(resolveLocalTarBinary(), ["-tzf", path.join(tempDir, "folder.tar.gz")], (error, stdout) => (error ? reject(error) : resolve(stdout)));
    });
    expect(listing).toContain("docs/a.txt");
    expect(listing).not.toContain("docs/b.txt");

    // The input itself is in the bin.
    prismaMock.fileEntry.findMany.mockResolvedValue([{ relativePath: "docs/a.txt" }]);
    const denied = await request({ storageNodeId: "node_1", relativePaths: ["docs/a.txt"], targetDir: ".", outputName: "gone" });
    expect(denied.status).toBe(404);
  });

  it("compresses on a node whose stored base path still holds the ${APP_SLUG:-...} placeholder", async () => {
    // Every other path of the route expands the placeholder; tar's -C used the stored text and failed with "Cannot chdir".
    tempDir = await mkdtemp(path.join(os.tmpdir(), "vch-compress-"));
    const real = path.join(tempDir, "vcontrolhub");
    await mkdir(path.join(real, "docs"), { recursive: true });
    await writeFile(path.join(real, "docs", "a.txt"), "alpha");
    prismaMock.storageNode.findFirst.mockResolvedValue({ id: "node_1", driver: "LOCAL", basePath: `${tempDir}/\${APP_SLUG:-vcontrolhub}` });

    const response = await request({ storageNodeId: "node_1", relativePaths: ["docs/a.txt"], targetDir: ".", outputName: "slug" });

    expect(response.status).toBe(200);
    const listing = await new Promise<string>((resolve, reject) => {
      execFile(resolveLocalTarBinary(), ["-tzf", path.join(real, "slug.tar.gz")], (error, stdout) => (error ? reject(error) : resolve(stdout)));
    });
    expect(listing).toContain("docs/a.txt");
  });

  it("creates a tar.gz archive from selected local files and indexes it", async () => {
    await setupLocalNode();

    const response = await request({
      storageNodeId: "node_1",
      relativePaths: ["docs/a.txt", "docs/b.txt"],
      targetDir: "docs",
      outputName: "selected",
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      name: "selected.tar.gz",
      relativePath: "docs/selected.tar.gz",
    });
    expect(createFileEntryMock).toHaveBeenCalledWith(expect.objectContaining({
      storageNodeId: "node_1",
      name: "selected.tar.gz",
      entryType: "FILE",
      mimeType: "application/gzip",
      relativePath: "docs/selected.tar.gz",
    }));

    const archivePath = path.join(tempDir, "docs", "selected.tar.gz");
    expect(auditUserAction).toHaveBeenCalledWith("u_1", "storage.archive_compress", {
      storageNodeId: "node_1", sourcePaths: ["docs/a.txt", "docs/b.txt"], sourceCount: 2, archivePath: "docs/selected.tar.gz",
    }, "INFO", "team");
    await new Promise<void>((resolve, reject) => {
      execFile(resolveLocalTarBinary(), ["-tzf", archivePath], (error, stdout) => {
        if (error) return reject(error);
        expect(stdout).toContain("docs/a.txt");
        expect(stdout).toContain("docs/b.txt");
        resolve();
      });
    });
  });

  it.each(["trash/sub", "trash\\sub"])("refuses to create an archive or its parent under the recycled path %s", async (targetDir) => {
    await setupLocalNode();
    await mkdir(path.join(tempDir, "trash"));
    prismaMock.fileEntry.findFirst.mockImplementation(({ where }) =>
      where.isDeleted && where.relativePath.in.includes("trash") ? { id: "deleted-dir", relativePath: "trash" } : null,
    );

    const response = await request({ storageNodeId: "node_1", relativePaths: ["docs/a.txt"], targetDir, outputName: "bundle" });

    expect(response.status).toBe(409);
    expect(createFileEntryMock).not.toHaveBeenCalled();
    await expect(access(path.join(tempDir, "trash/sub"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rechecks the destination if a directory was recycled while tar was running", async () => {
    await setupLocalNode();
    let recycled = false;
    assertStorageAccessMock.mockImplementation(({ writeBytes }) => {
      if (writeBytes !== undefined) recycled = true;
      return { allowed: true };
    });
    prismaMock.fileEntry.findFirst.mockImplementation(({ where }) =>
      recycled && where.isDeleted && where.relativePath.in.includes("docs") ? { id: "deleted-dir", relativePath: "docs" } : null,
    );

    const response = await request({ storageNodeId: "node_1", relativePaths: ["docs/a.txt"], targetDir: "docs", outputName: "bundle" });

    expect(response.status).toBe(409);
    expect(createFileEntryMock).not.toHaveBeenCalled();
    await expect(access(path.join(tempDir, "docs/bundle.tar.gz"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("admits the finished archive against the grant's quota, as an extraction is admitted", async () => {
    // The archive was written and indexed with no size check at all: an account with a quota could fill the node
    // with archives of its own files.
    await setupLocalNode();
    const admission = { allowed: true, releaseQuotaGuard: vi.fn() };
    assertStorageAccessMock.mockImplementation(async (input: { writeBytes?: number }) => (input.writeBytes === undefined ? { allowed: true } : admission));

    const response = await request({ storageNodeId: "node_1", relativePaths: ["docs/a.txt"], targetDir: "docs", outputName: "selected" });

    expect(response.status).toBe(200);
    const { size } = await response.json();
    expect(size).toBeGreaterThan(0);
    expect(assertStorageAccessMock).toHaveBeenCalledWith(expect.objectContaining({ operation: "write", relativePath: "docs/selected.tar.gz", writeBytes: size }));
    // The quota lock is held until the archive is in the index, and always let go.
    expect(releaseStorageQuotaGuardMock).toHaveBeenCalledWith(admission);
    expect(createFileEntryMock.mock.invocationCallOrder[0]).toBeLessThan(releaseStorageQuotaGuardMock.mock.invocationCallOrder[0]!);
  });

  it("removes the archive and says why when it does not fit the quota", async () => {
    await setupLocalNode();
    assertStorageAccessMock.mockImplementation(async (input: { writeBytes?: number }) => (input.writeBytes === undefined ? { allowed: true } : { allowed: false, reason: "quota_exceeded" }));

    const response = await request({ storageNodeId: "node_1", relativePaths: ["docs/a.txt"], targetDir: "docs", outputName: "selected" });

    expect(response.status).toBe(403);
    expect((await response.json()).error).toMatch(/quota/i);
    expect(createFileEntryMock).not.toHaveBeenCalled();
    await expect(access(path.join(tempDir, "docs", "selected.tar.gz"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects when output archive already exists", async () => {
    await setupLocalNode();
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ id: "existing" });

    const response = await request({
      storageNodeId: "node_1",
      relativePaths: ["docs/a.txt"],
      targetDir: "docs",
      outputName: "selected.tar.gz",
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: "Target archive /docs/selected.tar.gz already exists",
    });
    expect(createFileEntryMock).not.toHaveBeenCalled();
  });

  it("checks write access before read access", async () => {
    await setupLocalNode();
    // Denials surface the localized copy for the reason code, not the raw
    // reason — use a real code (no_access) and check shape + call count.
    assertStorageAccessMock.mockResolvedValueOnce({ allowed: false, reason: "no_access" });

    const response = await request({
      storageNodeId: "node_1",
      relativePaths: ["docs/a.txt"],
      targetDir: "docs",
      outputName: "selected",
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: expect.any(String) });
    expect(assertStorageAccessMock).toHaveBeenCalledTimes(1);
    // The single call is the write check on the target directory, proving
    // write access is verified before any per-file read checks run.
    expect(assertStorageAccessMock).toHaveBeenCalledWith(expect.objectContaining({
      operation: "write",
      relativePath: "docs",
    }));
  });

  it("rejects unsafe output names", async () => {
    await setupLocalNode();

    const response = await request({
      storageNodeId: "node_1",
      relativePaths: ["docs/a.txt"],
      outputName: "../escape.tar.gz",
    });

    expect(response.status).toBe(400);
    expect(createFileEntryMock).not.toHaveBeenCalled();
  });

  it("releases the compression slot when mkdtemp fails so later requests are not stuck with 429", async () => {
    await setupLocalNode();
    const mkdtempSpy = vi.spyOn(fs, "mkdtemp")
      .mockRejectedValueOnce(Object.assign(new Error("EACCES"), { code: "EACCES" }))
      .mockRejectedValueOnce(Object.assign(new Error("EACCES"), { code: "EACCES" }));
    try {
      const first = await request({ storageNodeId: "node_1", relativePaths: ["docs/a.txt"], targetDir: "docs", outputName: "first" });
      expect(first.status).toBe(500);
      expect((await first.json()).error).toContain("destination");
      const second = await request({ storageNodeId: "node_1", relativePaths: ["docs/a.txt"], targetDir: "docs", outputName: "second" });
      expect(second.status).toBe(500);
      // Without freeing the slot inside try/finally, the 3rd request for this user would return 429 forever.
      const third = await request({ storageNodeId: "node_1", relativePaths: ["docs/a.txt"], targetDir: "docs", outputName: "third" });
      expect(third.status).toBe(200);
    } finally {
      mkdtempSpy.mockRestore();
    }
  });

  it("aborts tar streaming immediately with 403 when archive output exceeds remaining grant capacity", async () => {
    await setupLocalNode();
    // Write incompressible-enough bytes so the gzipped tar stream easily exceeds 32 bytes.
    await writeFile(path.join(tempDir, "docs", "big.bin"), Buffer.alloc(64 * 1024, 0x5a).map((v, i) => (v + i * 31) & 0xff));
    getStorageWriteCapacityMock.mockResolvedValueOnce({ remainingBytes: BigInt(32), maxFileBytes: null });
    largestAllowedWriteMock.mockReturnValueOnce(BigInt(32));

    const response = await request({
      storageNodeId: "node_1",
      relativePaths: ["docs/big.bin"],
      targetDir: "docs",
      outputName: "capped",
    });

    expect(response.status).toBe(403);
    expect((await response.json()).error).toMatch(/quota/i);
    expect(createFileEntryMock).not.toHaveBeenCalled();
    await expect(access(path.join(tempDir, "docs", "capped.tar.gz"))).rejects.toThrow();
  });
});
