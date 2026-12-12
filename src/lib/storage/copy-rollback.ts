import { ConflictError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { localPathVersion, removeLocalVersion } from "./local-identity";
import { createAgentFileClient } from "./agent-file-client";
import { createWebDavClient } from "./webdav-client";
import { getStorageDriverCapabilities } from "./drivers";
import type { StorageNodeWithCredentials } from "./fs-backend";

export async function copyVersion(node: StorageNodeWithCredentials, relativePath: string) {
  const { versionStrength } = getStorageDriverCapabilities(node.driver);
  if (versionStrength === "object-identity") return localPathVersion(node.basePath, relativePath);
  if (versionStrength === "strong-etag-if-present") return (await createWebDavClient(node).stat(relativePath, true))?.etag ?? null;
  if (versionStrength === "agent-version" && node.id) return (await createAgentFileClient(node.id).stat(relativePath))?.etag ?? null;
  // SFTP v3 supplies neither inode nor a conditional unlink operation.
  return null;
}

export async function rollbackPublishedCopy(node: StorageNodeWithCredentials, target: string, version: string | null) {
  const changed = () => new ConflictError(apiCopy("apiCopy.files.op.changed"));
  if (!version) throw changed();
  const { versionStrength } = getStorageDriverCapabilities(node.driver);
  if (versionStrength === "strong-etag-if-present") return createWebDavClient(node).delete(target, version);
  if (versionStrength === "agent-version" && node.id) return createAgentFileClient(node.id).delete(target, false, version);
  if (versionStrength !== "object-identity") throw changed();
  await removeLocalVersion(node.basePath, target, version);
}
