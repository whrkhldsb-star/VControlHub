// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { encryptSshPrivateKey } from "@/lib/ssh/ssh-key-crypto";
import {
  localPath,
  requirePermissionMock,
  prismaMock,
  createFileEntryMock,
  createRemoteDirectoryMock,
  deleteRemoteFileMock,
  mkdirMock,
  rmdirMock,
  lstatMock,
  rmMock,
  assertStorageAccess,
  createFolder,
} from "./file-route-fixtures";

function folderForm(input: {
  storageNodeId?: string;
  currentPath?: string;
  folderName?: string;
}) {
  const formData = new FormData();
  if (input.storageNodeId !== undefined)
    formData.set("storageNodeId", input.storageNodeId);
  if (input.currentPath !== undefined)
    formData.set("currentPath", input.currentPath);
  if (input.folderName !== undefined)
    formData.set("folderName", input.folderName);
  return formData;
}

describe("POST /api/files/folders", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requirePermissionMock.mockResolvedValue({
      userId: "user-1",
      username: "alice",
      roles: ["operator"],
      mustChangePassword: false,
    });
  });

  it("rejects unsafe current paths before DB lookups or filesystem writes", async () => {
    const result = await createFolder(folderForm({
        storageNodeId: "node-1",
        currentPath: "..",
        folderName: "docs",
      }),
    );

    expect(result.error).toMatch(/路径/) // in the language of the action: these tests run as a Chinese user;
    expect(prismaMock.fileEntry.findFirst).not.toHaveBeenCalled();
    expect(prismaMock.storageNode.findFirst).not.toHaveBeenCalled();
    expect(mkdirMock).not.toHaveBeenCalled();
    expect(createFileEntryMock).not.toHaveBeenCalled();
  });

  it("normalizes safe folder paths before checking existence and creating SFTP directories", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
    prismaMock.storageNode.findFirst.mockResolvedValueOnce({
      id: "node-1",
      name: "remote",
      teamId: "team-1",
      driver: "SFTP",
      basePath: "/data/root/",
      host: "203.0.113.10",
      port: 22,
      username: "deployer",
      serverId: "srv-1",
      server: {
        connectionType: "SSH_KEY",
        password: null,
        teamId: "team-1",
        sshKey: { teamId: "team-1", privateKey: encryptSshPrivateKey("PRIVATE KEY") },
      },
    });
    createFileEntryMock.mockResolvedValueOnce({ id: "folder-1" });

    const result = await createFolder(folderForm({
        storageNodeId: "node-1",
        currentPath: "team\\alpha",
        folderName: "docs",
      }),
    );

    expect(result.success).toContain("/team/alpha/docs");
    expect(assertStorageAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        storageNodeId: "node-1",
        relativePath: "team/alpha/docs",
        operation: "write",
        session: expect.objectContaining({ userId: "user-1" }),
      }),
    );
    expect(prismaMock.fileEntry.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ relativePath: "team/alpha/docs" }),
      }),
    );
    expect(createRemoteDirectoryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        remotePath: "/data/root/team/alpha/docs",
        recursive: false,
      }),
    );
    expect(createFileEntryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "docs",
        relativePath: "team/alpha/docs",
      }),
    );
  });

  it("checks directory write ACL before inspecting path occupancy", async () => {
    prismaMock.storageNode.findFirst.mockResolvedValueOnce({
      id: "node-1",
      name: "remote",
      teamId: "team-1",
      driver: "SFTP",
      basePath: "/data/root/",
      host: "203.0.113.10",
      port: 22,
      username: "deployer",
      serverId: "srv-1",
      server: {
        connectionType: "SSH_KEY",
        password: null,
        teamId: "team-1",
        sshKey: { teamId: "team-1", privateKey: encryptSshPrivateKey("PRIVATE KEY") },
      },
    });
    vi.mocked(assertStorageAccess).mockResolvedValueOnce({
      allowed: false,
      reason: "path_not_allowed",
    });

    const result = await createFolder(folderForm({
        storageNodeId: "node-1",
        currentPath: "secrets",
        folderName: "leak",
      }),
    );

    expect(prismaMock.fileEntry.findFirst).not.toHaveBeenCalled();
    expect(result).toMatchObject({ error: "请求路径无效或超出授权范围" });
    expect(assertStorageAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        storageNodeId: "node-1",
        relativePath: "secrets/leak",
        operation: "write",
      }),
    );
    expect(createRemoteDirectoryMock).not.toHaveBeenCalled();
    expect(mkdirMock).not.toHaveBeenCalled();
    expect(createFileEntryMock).not.toHaveBeenCalled();
  });

  it("rolls back a newly-created local folder when indexing fails", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
    prismaMock.storageNode.findFirst.mockResolvedValueOnce({
      id: "node-local",
      name: "local",
      driver: "LOCAL",
      basePath: "/srv/storage",
      host: null,
      port: null,
      username: null,
      server: null,
    });
    mkdirMock.mockResolvedValueOnce(undefined);
    lstatMock.mockResolvedValueOnce({ dev: 1, ino: 2 }).mockResolvedValueOnce({ dev: 1, ino: 2 });
    createFileEntryMock.mockRejectedValueOnce(new Error("Index write failed"));

    const result = await createFolder(folderForm({
        storageNodeId: "node-local",
        currentPath: "docs",
        folderName: "drafts",
      }),
    );

    expect(result).toMatchObject({ error: "Index write failed" });
    expect(mkdirMock).toHaveBeenCalledWith(localPath("docs/drafts"), {
      recursive: false,
    });
    expect(rmdirMock).toHaveBeenCalledWith(localPath("docs/drafts"));
    expect(rmMock).not.toHaveBeenCalled();
  });

  it("preserves a newly-created SFTP folder when indexing fails", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
    prismaMock.storageNode.findFirst.mockResolvedValueOnce({
      id: "node-sftp",
      name: "remote",
      teamId: "team-1",
      driver: "SFTP",
      basePath: "/data/root",
      host: null,
      port: null,
      username: null,
      serverId: "srv-1",
      server: {
        host: "203.0.113.10",
        port: 22,
        username: "root",
        connectionType: "SSH_KEY",
        password: null,
        teamId: "team-1",
        sshKey: { teamId: "team-1", privateKey: encryptSshPrivateKey("PRIVATE KEY") },
      },
    });
    createRemoteDirectoryMock.mockResolvedValueOnce(undefined);
    createFileEntryMock.mockRejectedValueOnce(new Error("Index write failed"));

    const result = await createFolder(folderForm({
        storageNodeId: "node-sftp",
        currentPath: "team",
        folderName: "drafts",
      }),
    );

    expect(result).toMatchObject({ error: "Index write failed" });
    expect(createRemoteDirectoryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        remotePath: "/data/root/team/drafts",
        recursive: false,
      }),
    );
    // SFTP emptiness cannot be confirmed cheaply, so compensation keeps the
    // directory rather than risk deleting concurrently written files.
    expect(deleteRemoteFileMock).not.toHaveBeenCalled();
  });
});
