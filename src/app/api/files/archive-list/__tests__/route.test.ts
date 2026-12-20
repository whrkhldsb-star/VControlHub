import { mkdtemp, open, realpath, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { requireApiPermissionMock, assertStorageAccessMock, listExternalArchiveMock, prismaMock, openFileMock, pinFileMock, localFiles } =
  vi.hoisted(() => ({
    requireApiPermissionMock: vi.fn(),
    assertStorageAccessMock: vi.fn(),
    listExternalArchiveMock: vi.fn(),
    prismaMock: { storageNode: { findFirst: vi.fn() }, fileEntry: { findFirst: vi.fn() } },
    openFileMock: vi.fn(),
    pinFileMock: vi.fn(),
    localFiles: {} as { pinWindowsArchivePath?: typeof import("@/lib/storage/open-local-file").pinWindowsArchivePath },
  }));

vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: requireApiPermissionMock,
}));
vi.mock("@/lib/storage/access-control", () => ({
  assertStorageAccess: assertStorageAccessMock,
  releaseStorageQuotaGuard: vi.fn(async () => undefined),
}));
vi.mock("@/lib/db", () => ({ prisma: prismaMock }));
// The 7z / unrar listing itself is tested with the real tools in src/lib/storage/__tests__/archive-external-list.test.ts.
vi.mock("@/lib/storage/archive-external-list", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/storage/archive-external-list")>()),
  listExternalArchive: listExternalArchiveMock,
}));
// On Windows both helpers start PowerShell, which compiles C# on every start; storage's own tests cover
// them. The route's choices are tested on plain opens of the same files, except where the pin is the point.
vi.mock("@/lib/storage/open-local-file", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/storage/open-local-file")>();
  localFiles.pinWindowsArchivePath = original.pinWindowsArchivePath;
  return { ...original, openManagedLocalFile: openFileMock, pinWindowsArchivePath: pinFileMock };
});

import { tarFixture, zipFixture } from "@/lib/storage/__tests__/archive-fixtures";
import { ExternalArchiveError } from "@/lib/storage/archive-external-list";
import { GET } from "../route";

let tempDir: string;

async function createTarGz() {
  tempDir = await mkdtemp(path.join(os.tmpdir(), "vch-archive-list-"));
  const archivePath = path.join(tempDir, "backup.tar.gz");
  await writeFile(archivePath, gzipSync(tarFixture([{ name: "hello.txt", data: "hello" }])));
  return archivePath;
}

describe("GET /api/files/archive-list", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValue({
      session: { userId: "u_1", username: "admin", roles: ["admin"] },
    });
    assertStorageAccessMock.mockResolvedValue({ allowed: true });
    prismaMock.fileEntry.findFirst.mockResolvedValue(null);
    openFileMock.mockImplementation((basePath: string, relativePath: string) => open(path.join(basePath, relativePath), "r"));
    pinFileMock.mockImplementation(async (basePath: string, relativePath: string) => ({
      fd: undefined, cwd: path.join(await realpath(basePath), relativePath), held: () => true, close: async () => undefined,
    }));
  });

  afterEach(async () => {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    tempDir = "";
  });

  it("lists .tar.gz archives before falling back to plain .gz handling", async () => {
    await createTarGz();
    prismaMock.storageNode.findFirst.mockResolvedValue({
      id: "node_1",
      name: "local",
      driver: "LOCAL",
      basePath: tempDir,
    });

    const response = await GET(
      new NextRequest(
        `https://app.example.test/api/files/archive-list?nodeId=node_1&driver=LOCAL&relativePath=${encodeURIComponent("backup.tar.gz")}&name=backup.tar.gz`,
      ),
    );

    expect(response.status).toBe(200);
    expect(assertStorageAccessMock).toHaveBeenCalledWith({
      session: { userId: "u_1", username: "admin", roles: ["admin"] },
      storageNodeId: "node_1",
      relativePath: "backup.tar.gz",
      operation: "read",
    });
    await expect(response.json()).resolves.toMatchObject({
      entries: [
        expect.objectContaining({ name: "hello.txt", isDirectory: false }),
      ],
    });
  });

  it("rejects a Windows LOCAL archive below a recycled folder regardless of case or separator spelling", async () => {
    // Deleting only marks the index; the bytes stay on disk and used to be listed like any other archive.
    await createTarGz();
    prismaMock.storageNode.findFirst.mockResolvedValue({ id: "node_1", name: "local", driver: "LOCAL", basePath: tempDir });
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ id: "deleted-folder" });

    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      const response = await GET(
        new NextRequest("https://app.example.test/api/files/archive-list?nodeId=node_1&relativePath=FOLDER%5Cbackup.tar.gz"),
      );

      expect(response.status).toBe(404);
      expect(prismaMock.fileEntry.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: { storageNodeId: "node_1", isDeleted: true, relativePath: { in: ["FOLDER", "FOLDER/backup.tar.gz"], mode: "insensitive" } },
      }));
      expect(assertStorageAccessMock).toHaveBeenCalledWith(expect.objectContaining({ relativePath: "FOLDER/backup.tar.gz" }));
    } finally {
      platform.mockRestore();
    }
  });

  it("lists a ZIP's contents (unzip -l on Ubuntu printed dates the parser skipped, so every ZIP looked empty)", async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "vch-archive-list-zip-"));
    await writeFile(path.join(tempDir, "release.zip"), zipFixture([
      { name: "release/", directory: true },
      { name: "release/程序.exe", data: "MZ", deflate: true },
    ]));
    prismaMock.storageNode.findFirst.mockResolvedValue({ id: "node_1", name: "local", driver: "LOCAL", basePath: tempDir });

    const response = await GET(
      new NextRequest(`https://app.example.test/api/files/archive-list?nodeId=node_1&driver=LOCAL&relativePath=release.zip&name=release.zip`),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      entries: [
        expect.objectContaining({ name: "release", isDirectory: true }),
        expect.objectContaining({ name: "release/程序.exe", size: 2, isDirectory: false }),
      ],
    });
  });

  it("says a damaged ZIP is damaged instead of failing with a server error", async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "vch-archive-list-bad-"));
    await writeFile(path.join(tempDir, "bad.zip"), "plain text");
    prismaMock.storageNode.findFirst.mockResolvedValue({ id: "node_1", name: "local", driver: "LOCAL", basePath: tempDir });

    const response = await GET(
      new NextRequest(`https://app.example.test/api/files/archive-list?nodeId=node_1&driver=LOCAL&relativePath=bad.zip&name=bad.zip`),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: expect.stringMatching(/damaged|损坏/) });
  });

  it("lists .7z and .rar archives through the server's tool and keeps unsafe members out", async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "vch-archive-list-ext-"));
    prismaMock.storageNode.findFirst.mockResolvedValue({ id: "node_1", name: "local", driver: "LOCAL", basePath: tempDir });
    for (const [file, kind] of [["photos.7z", "7z"], ["photos.RAR", "rar"]] as const) {
      await writeFile(path.join(tempDir, file), "archive bytes");
      listExternalArchiveMock.mockResolvedValueOnce([
        { name: "photos", size: 0, isDirectory: true },
        { name: "photos/夏天.jpg", size: 2048, isDirectory: false },
        { name: "../outside.txt", size: 1, isDirectory: false },
      ]);

      const response = await GET(new NextRequest(`https://app.example.test/api/files/archive-list?nodeId=node_1&relativePath=${file}&name=${file}`));

      expect(response.status).toBe(200);
      expect((await response.json()).entries.map((entry: { name: string }) => entry.name)).toEqual(["photos", "photos/夏天.jpg"]);
      if (process.platform === "win32") expect(listExternalArchiveMock).toHaveBeenLastCalledWith(kind, path.join(await realpath(tempDir), file));
      else expect(listExternalArchiveMock).toHaveBeenLastCalledWith(kind, expect.stringMatching(/\/fd\/3$/), { fd: expect.any(Number) });
    }
  });

  it("says in words why a .7z or .rar archive cannot be listed", async () => {
    // Every failure — no tool, an encrypted file list, a damaged file — was a 500 that named a missing tool.
    tempDir = await mkdtemp(path.join(os.tmpdir(), "vch-archive-list-ext-"));
    await writeFile(path.join(tempDir, "a.7z"), "archive bytes");
    await writeFile(path.join(tempDir, "a.rar"), "archive bytes");
    prismaMock.storageNode.findFirst.mockResolvedValue({ id: "node_1", name: "local", driver: "LOCAL", basePath: tempDir });
    const ask = async (file: string, error: ExternalArchiveError) => {
      listExternalArchiveMock.mockRejectedValueOnce(error);
      const response = await GET(new NextRequest(`https://app.example.test/api/files/archive-list?nodeId=node_1&relativePath=${file}&name=${file}`));
      expect(response.status).toBe(400);
      return (await response.json()).error as string;
    };

    expect(await ask("a.rar", new ExternalArchiveError("toolMissing", "rar", "unrar"))).toBe("This server has no unrar command, so the contents of .rar archives cannot be shown");
    expect(await ask("a.7z", new ExternalArchiveError("passwordProtected", "7z"))).toMatch(/protected by a password/);
    expect(await ask("a.7z", new ExternalArchiveError("unreadable", "7z", "Is not archive"))).toMatch(/damaged/);
    expect(await ask("a.7z", new ExternalArchiveError("listingTooLarge", "7z"))).toMatch(/too many entries/);
  });

  it.skipIf(process.platform !== "win32")("keeps the external tool's filename pinned until listing finishes", async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "vch-list-pin-"));
    const file = path.join(tempDir, "file.7z");
    await writeFile(file, "archive");
    prismaMock.storageNode.findFirst.mockResolvedValue({ id: "node_1", name: "local", driver: "LOCAL", basePath: tempDir });
    pinFileMock.mockImplementation(localFiles.pinWindowsArchivePath!);
    listExternalArchiveMock.mockImplementationOnce(async () => {
      await expect(rename(file, file + ".old")).rejects.toThrow();
      return [];
    });
    const response = await GET(new NextRequest("https://app.example.test/api/files/archive-list?nodeId=node_1&relativePath=file.7z&name=file.7z"));
    expect(response.status).toBe(200);
    await rename(file, file + ".old");
  });

  it("rejects archive listing outside the caller storage grant", async () => {
    await createTarGz();
    assertStorageAccessMock.mockResolvedValueOnce({
      allowed: false,
      reason: "no_access",
    });
    prismaMock.storageNode.findFirst.mockResolvedValue({
      id: "node_1",
      name: "local",
      driver: "LOCAL",
      basePath: tempDir,
    });

    const response = await GET(
      new NextRequest(
        `https://app.example.test/api/files/archive-list?nodeId=node_1&driver=LOCAL&relativePath=${encodeURIComponent("backup.tar.gz")}&name=backup.tar.gz`,
      ),
    );

    expect(response.status).toBe(403);
    // Denials surface the localized copy for the reason code, not the raw
    // reason string.
    await expect(response.json()).resolves.toMatchObject({
      error: expect.any(String),
    });
  });

  it("rejects missing nodeId with validation error", async () => {
    const response = await GET(
      new NextRequest(
        `https://app.example.test/api/files/archive-list?driver=LOCAL&relativePath=${encodeURIComponent("backup.tar.gz")}`,
      ),
    );

    expect(response.status).toBe(400);
    expect(prismaMock.storageNode.findFirst).not.toHaveBeenCalled();
  });

  it("rejects an SFTP node even when the client claims it is local", async () => {
    prismaMock.storageNode.findFirst.mockResolvedValue({
      id: "node_sftp",
      name: "remote",
      driver: "SFTP",
      basePath: "/",
    });

    const response = await GET(
      new NextRequest(
        "https://app.example.test/api/files/archive-list?nodeId=node_sftp&driver=LOCAL&relativePath=etc%2Fpasswd&name=passwd",
      ),
    );

    expect(response.status).toBe(400);
    // Words the page can show, and a flag it can act on: download instead.
    const body = await response.json();
    expect(body.remoteArchive).toBe(true);
    expect([
      "只有本地存储节点支持在线查看压缩包内容。请下载该压缩包后在设备上打开。",
      "Only local storage nodes can list what an archive holds. Download the archive and open it on your device.",
    ]).toContain(body.error);
    expect(assertStorageAccessMock).not.toHaveBeenCalled();
  });

  it.each(["WEBDAV", "AGENT"])("answers a %s node the same way instead of failing the query (S3-P2-4)", async (driver) => {
    prismaMock.storageNode.findFirst.mockResolvedValue({ id: "node_remote", name: "remote", driver, basePath: "/" });
    // The page names the node's driver: it used to be refused as "Invalid enum value" before the route was reached.
    const response = await GET(
      new NextRequest(`https://app.example.test/api/files/archive-list?nodeId=node_remote&driver=${driver}&relativePath=backup.zip&name=backup.zip`),
    );
    expect(response.status).toBe(400);
    expect((await response.json()).remoteArchive).toBe(true);
    expect(assertStorageAccessMock).not.toHaveBeenCalled();
  });

  it("detects archive format from relativePath even when name is generic", async () => {
    await createTarGz();
    prismaMock.storageNode.findFirst.mockResolvedValue({
      id: "node_1",
      name: "local",
      driver: "LOCAL",
      basePath: tempDir,
    });

    const response = await GET(
      new NextRequest(
        `https://app.example.test/api/files/archive-list?nodeId=node_1&driver=LOCAL&relativePath=${encodeURIComponent("backup.tar.gz")}&name=archive`,
      ),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      entries: [
        expect.objectContaining({ name: "hello.txt", isDirectory: false }),
      ],
    });
  });
});
