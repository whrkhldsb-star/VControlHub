import { BusinessError, ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { createAgentDriver } from "./agent";
import { isStorageDriverName, storageDriverCapabilities, type StorageDriverName } from "./capabilities";
import { createLocalDriver } from "./local";
import { createSftpDriver } from "./sftp";
import type { StorageDriver, StorageNodeWithCredentials } from "./types";
import { createWebDavDriver } from "./webdav";

export { isStorageDriverName, storageDriverCapabilities, type StorageDriverCapabilities, type StorageDriverName } from "./capabilities";
export { resolveManagedLocalEntryPath } from "./local";
export { managedSftpWriteRoot } from "./sftp";
export type { DeleteOptions, StorageDriver, StorageFileNode, StorageNodeWithCredentials, StoragePublication, StorageRange, StorageStat, StorageStream } from "./types";

const factories = {
  LOCAL: createLocalDriver,
  SFTP: createSftpDriver,
  WEBDAV: createWebDavDriver,
  AGENT: createAgentDriver,
} satisfies Record<StorageDriverName, (node: StorageNodeWithCredentials) => StorageDriver>;

const unsupported = {
  create: (v0: string) => apiCopy("apiCopy.unsupported.storage.driver.for.create.38fea12e", { v0 }),
  write: (v0: string) => apiCopy("apiCopy.unsupported.storage.driver.for.write.b1442a38", { v0 }),
  read: (v0: string) => apiCopy("apiCopy.unsupported.storage.driver.for.read.b2c82a5f", { v0 }),
  stat: (v0: string) => apiCopy("apiCopy.unsupported.storage.driver.for.stat.8a21e7e0", { v0 }),
  delete: (v0: string) => apiCopy("apiCopy.unsupported.storage.driver.for.delete.960924c3", { v0 }),
  rename: (v0: string) => apiCopy("apiCopy.unsupported.storage.driver.for.rename.b9ceac0e", { v0 }),
};

/** Configuration-only lookup for route selection and version policy. Does not decrypt credentials. */
export function getStorageDriverCapabilities(driver: string) {
  if (!isStorageDriverName(driver)) throw new BusinessError(t("backend.storage.unsupportedNodeType"));
  return storageDriverCapabilities[driver];
}

/** Bind only for the lifetime of the operation. A reloaded node may use a different root or transport. */
export function getStorageDriver(node: StorageNodeWithCredentials, operation?: keyof typeof unsupported): StorageDriver {
  if (!isStorageDriverName(node.driver)) {
    if (operation) throw new ValidationError(unsupported[operation](String(node.driver)));
    throw new BusinessError(t("backend.storage.unsupportedNodeType"));
  }
  return factories[node.driver](node);
}
