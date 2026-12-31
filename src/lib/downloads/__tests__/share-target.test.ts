// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { NotFoundError } from "@/lib/errors";

const db = vi.hoisted(() => ({ downloadTask: { findMany: vi.fn() }, fileEntry: { findFirst: vi.fn() } }));
const permissions = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("../visibility", () => ({ downloadPermissions: permissions }));

import { createShareLinkFromFileEntry } from "@/lib/share-link/service";
import { readDownloadForShare } from "../service";

const session: SessionPayload = { userId: "user", username: "owner", roles: ["admin"], currentTeamId: "team", mustChangePassword: false };
const file = { name: "album/song.ogg", size: 23, sha256: "0".repeat(64) };
const drive = { id: "drive", basePath: "/data" };
const server = () => ({ id: "server", host: "fixture.invalid", storageNode: drive, agentFileShares: [] });
const task = () => ({
  id: "task", fileName: "song.ogg", fileSize: "9007199254740993", url: "https://fixture.invalid/song.ogg",
  status: "COMPLETED", targetPath: "/data/downloads", directStorageNodeId: drive.id, server: server(),
});
const resolve = () => readDownloadForShare(session, "task", "en");

describe("sharing from a completed download", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    permissions.mockResolvedValue([{ canControl: false, canDelete: false }]);
  });

  it("uses the current customer's exact indexed file, size and drive even with read-only download access", async () => {
    db.downloadTask.findMany.mockResolvedValueOnce([task()]);
    const downloadTarget = await resolve();
    expect(db.downloadTask.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "task", teamId: "team", status: "COMPLETED" }),
    }));
    db.fileEntry.findFirst.mockResolvedValueOnce(null);
    await expect(createShareLinkFromFileEntry({ session, downloadTarget })).rejects.toBeInstanceOf(NotFoundError);
    expect(db.fileEntry.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      relativePath: "downloads/song.ogg", storageNodeId: "drive", size: BigInt("9007199254740993"),
      entryType: "FILE", isDeleted: false, storageNode: expect.objectContaining({ teamId: "team" }),
      AND: { storageNode: { is: { basePath: "/data", server: { is: expect.objectContaining({ id: "server" }) } } } },
    }) }));
  });

  it("takes a single nested torrent member from the manifest and binds its Agent root", async () => {
    const rootIdentity = "v2:" + "a".repeat(64);
    db.downloadTask.findMany.mockResolvedValueOnce([{
      ...task(), fileSize: "23", url: "magnet:?xt=urn:btih:abcdef", transferManifest: { version: 1, files: [file] },
      agentStorageNodeId: "agent", agentRootIdentity: rootIdentity,
      server: { ...server(), agentFileShares: [{ rootIdentity, node: { ...drive, id: "agent" } }] },
    }]);
    expect(await resolve()).toMatchObject({
      relativePath: "downloads/album/song.ogg", storageNodeId: "agent", size: BigInt(23),
      AND: { storageNode: { is: { agentFileShare: { is: { serverId: "server", rootIdentity } } } } },
    });
  });

  it("refuses tasks outside the current folder grants", async () => {
    db.downloadTask.findMany.mockResolvedValueOnce([task()]);
    permissions.mockResolvedValueOnce([null]);
    await expect(resolve()).rejects.toBeInstanceOf(NotFoundError);
  });

  it.each([
    { status: "RUNNING" },
    { directStorageNodeId: "detached" },
    { transferManifest: { directEndpoint: "old" } },
    { url: "magnet:?xt=urn:btih:abcdef", transferManifest: { version: 1, files: [file, { ...file, name: "cover.png" }] } },
  ])("refuses an unavailable or ambiguous target (%j)", async patch => {
    db.downloadTask.findMany.mockResolvedValueOnce([{ ...task(), ...patch }]);
    await expect(resolve()).rejects.toBeInstanceOf(NotFoundError);
  });
});
