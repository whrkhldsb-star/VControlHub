import { resolveLocalAbsolutePath } from "./path-utils";
import { storageDriverCapabilities } from "./drivers/capabilities";
import { isMissingBackingObjectError } from "./fs-backend";
import { localRootIdentity, localPathVersion } from "./local-identity";
import { stat } from "node:fs/promises";
import { Prisma } from "@prisma/client";
import { BusinessError, ConflictError } from "@/lib/errors";
import { serviceT } from "@/lib/i18n/service-locale";
import { statRemoteEntry } from "@/lib/ssh/client";
import { resolveStorageRemotePath } from "@/lib/storage/remote-containment";
import { resolveStorageSshCredentials } from "@/lib/ssh/sftp-credentials";
import { createRemoteStorageClient } from "./agent-file-client";
import { SSH_CONNECTION_SERVER_SELECT } from "@/lib/ssh/server-connection-select";

export const restoreNodeSelect = {
  id: true,
  teamId: true,
  driver: true,
  basePath: true,
  webdavConfigEncrypted: true,
  agentFileShare: { select: { rootIdentity: true } },
  host: true,
  port: true,
  username: true,
  hostKeySha256: true,
  server: { select: SSH_CONNECTION_SERVER_SELECT },
} as const;

export type DeletedFileEntryWithNode = Prisma.FileEntryGetPayload<{
  include: { storageNode: { select: typeof restoreNodeSelect } };
}>;

export async function measureDeletedEntry(entry: Pick<DeletedFileEntryWithNode, "storageNode" | "entryType" | "relativePath" | "deletedAgentRoot" | "storageVersion">) {
  const t = await serviceT();
  function fileSize(size: number | null) {
    if (size === null || !Number.isSafeInteger(size) || size < 0) throw new BusinessError(t("backend.storage.remoteFileCheckFailed"));
    return BigInt(size);
  }
  const { rootIdentity } = storageDriverCapabilities[entry.storageNode.driver];
  const agent = rootIdentity === "paired-root";
  if (rootIdentity !== "device-inode" && (agent || entry.deletedAgentRoot) && (!agent || !entry.deletedAgentRoot || !entry.storageVersion ||
      entry.storageNode.agentFileShare?.rootIdentity !== entry.deletedAgentRoot)) {
    throw new ConflictError(t("backend.storage.recycledAgentChanged"));
  }
  if (rootIdentity === "endpoint-config" || agent) {
    let remoteEntry;
    try {
      remoteEntry = await createRemoteStorageClient({ ...entry.storageNode, expectedRoot: entry.deletedAgentRoot ?? undefined }).stat(entry.relativePath, true, true);
    } catch {
      throw new BusinessError(t("backend.storage.remoteFileCheckFailed"));
    }
    if (!remoteEntry) throw new BusinessError(t("backend.storage.remoteFileMissing"));
    if (agent && remoteEntry.etag !== entry.storageVersion) throw new ConflictError(t("backend.storage.recycledAgentChanged"));
    if (entry.entryType === "DIRECTORY" && !remoteEntry.isDirectory) {
      throw new BusinessError(t("backend.storage.remotePathNotDirectory"));
    }
    if (entry.entryType === "FILE" && remoteEntry.isDirectory) {
      throw new BusinessError(t("backend.storage.remotePathNotFile"));
    }
    return remoteEntry.isDirectory ? null : { size: fileSize(remoteEntry.size), storageVersion: remoteEntry.etag ?? null, checksumSha256: null };
  }
  if (rootIdentity === "device-inode") {
    const absolutePath = resolveLocalAbsolutePath(entry.storageNode.basePath, entry.relativePath);
    let fileStat;
    try {
      fileStat = await stat(absolutePath);
    } catch {
      throw new BusinessError(t("backend.storage.originalFileMissing"));
    }

    if (entry.deletedAgentRoot !== await localRootIdentity(entry.storageNode.basePath) ||
        !entry.storageVersion || entry.storageVersion !== await localPathVersion(entry.storageNode.basePath, entry.relativePath)) {
      throw new ConflictError(t("backend.storage.editableFileChangedOnDisk"));
    }
    if (entry.entryType === "DIRECTORY" && !fileStat.isDirectory()) {
      throw new BusinessError(t("backend.storage.originalPathNotDirectory"));
    }
    if (entry.entryType === "FILE" && !fileStat.isFile()) {
      throw new BusinessError(t("backend.storage.originalPathNotFile"));
    }
    return fileStat.isDirectory() ? null : { size: fileSize(fileStat.size) };
  }
  const credentials = resolveStorageSshCredentials(entry.storageNode);
  const { remotePath } = await resolveStorageRemotePath(entry.storageNode, entry.relativePath, { credentials });
  let remoteEntry;
  try {
    remoteEntry = await statRemoteEntry({ ...credentials, remotePath });
  } catch (error) {
    if (isMissingBackingObjectError(error)) throw new BusinessError(t("backend.storage.remoteFileMissing"));
    throw new BusinessError(t("backend.storage.remoteFileCheckFailed"));
  }
  if (!remoteEntry) {
    throw new BusinessError(t("backend.storage.remoteFileMissing"));
  }

  if (entry.entryType === "DIRECTORY" && remoteEntry.type !== "directory") {
    throw new BusinessError(t("backend.storage.remotePathNotDirectory"));
  }
  if (entry.entryType === "FILE" && remoteEntry.type !== "file") {
    throw new BusinessError(t("backend.storage.remotePathNotFile"));
  }
  return remoteEntry.type === "directory" ? null : { size: fileSize(remoteEntry.size), storageVersion: null, checksumSha256: null };
}
