import type { SessionPayload } from "@/lib/auth/session";
import { teamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { SSH_KEY_CREDENTIAL_SELECT } from "@/lib/ssh/ssh-key-crypto";
import {
  getStorageDriver, getStorageDriverCapabilities,
  type StorageFileNode, type StoragePublication, type StorageRange,
} from "./drivers";
import { normalizeRemoteRelativePath } from "./remote-path";

export type { StorageFileNode } from "./drivers";

export const storageFileNodeSelect = {
  id: true,
  agentFileShare: { select: { rootIdentity: true } },
  driver: true,
  basePath: true,
  webdavConfigEncrypted: true,
  host: true,
  port: true,
  username: true,
  teamId: true,
  hostKeySha256: true,
  serverId: true,
  server: {
    select: {
      id: true,
      teamId: true,
      origin: true,
      host: true,
      port: true,
      username: true,
      connectionType: true,
      managementMode: true,
      agentTokenHash: true,
      operatingSystem: true,
      password: true,
      hostKeySha256: true,
      sshKey: { select: SSH_KEY_CREDENTIAL_SELECT },
    },
  },
} as const;

export async function readStorageFileBuffer(node: StorageFileNode, relativePath: string, maxBytes?: number) {
  const driver = getStorageDriver(node, maxBytes === undefined ? undefined : "read");
  return driver.read(relativePath, maxBytes);
}

export async function streamStorageFile(node: StorageFileNode, relativePath: string, range?: StorageRange) {
  return getStorageDriver(node).stream(relativePath, range);
}

export async function writeStorageFileBuffer(
  node: StorageFileNode,
  relativePath: string,
  buffer: Buffer,
  assertHeld?: () => void,
) {
  assertHeld?.();
  return getStorageDriver(node).writeBuffer(relativePath, buffer, assertHeld);
}

/** A same-filesystem publication may consume the source. The caller owns cleanup for any remaining file. */
export async function writeStorageFileFromLocalPath(
  node: StorageFileNode,
  relativePath: string,
  sourcePath: string,
  upload?: StoragePublication,
) {
  upload?.guard?.assertHeld();
  return getStorageDriver(node).publish(relativePath, sourcePath, upload);
}

export async function deleteStorageFileBuffer(node: StorageFileNode, relativePath: string) {
  return getStorageDriver(node).deleteFile(relativePath);
}

export async function copyStorageFile(
  node: StorageFileNode,
  sourceRelativePath: string,
  destinationRelativePath: string,
  overwrite = true,
): Promise<{ size: number }> {
  if (sourceRelativePath === destinationRelativePath) {
    throw new ValidationError(t("backend.storage.copySourceDestinationMustDiffer"));
  }
  return getStorageDriver(node).copy(sourceRelativePath, destinationRelativePath, overwrite);
}

export function buildStorageFileDownloadUrl(
  node: Pick<StorageFileNode, "id" | "driver">,
  relativePath: string,
  download = false,
) {
  const params = new URLSearchParams({
    nodeId: node.id,
    path: normalizeRemoteRelativePath(relativePath),
  });
  if (download) params.set("download", "1");
  return `${getStorageDriverCapabilities(node.driver).downloadEndpoint}?${params.toString()}`;
}

type TeamSession = Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;

/**
 * Load a storage node for file I/O. When `session` is provided, applies
 * `teamWhere` so callers cannot open another team's node by id (IDOR).
 */
export async function getStorageFileNode(
  storageNodeId: string,
  session?: TeamSession | null,
) {
  return prisma.storageNode.findFirst({
    where: {
      id: storageNodeId,
      ...(session ? teamWhere(session) : {}),
    },
    select: storageFileNodeSelect,
  });
}
