import { ConflictError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { getStorageDriver, type DeleteOptions, type StorageNodeWithCredentials } from "./drivers";

export { managedSftpWriteRoot, resolveManagedLocalEntryPath, type StorageNodeWithCredentials } from "./drivers";

/**
 * Match a thrown error against the well-known "backing object already gone"
 * shapes so callers can decide whether to swallow it (e.g. on permanent
 * delete) or surface it as a real failure.
 */
export function isMissingBackingObjectError(error: unknown) {
  if (typeof error !== "object" || error === null) return false;
  const { code, status, statusCode } = error as { code?: unknown; status?: unknown; statusCode?: unknown };
  const httpStatus = status ?? statusCode;
  if (httpStatus != null && httpStatus !== 404 && httpStatus !== "404") return false;
  if (code != null) {
    if (code === "ENOENT" || code === 2 || code === "2" || code === 404 || code === "404") return true;
    // WebDavHttpError inherits the application's generic business-error code.
    return httpStatus != null && (code === "BUSINESS_RULE_FAILED" || code === "NOT_FOUND");
  }
  if (httpStatus != null) return true;
  return error instanceof Error && /no such file|not found|does not exist|不存在|no_such_file/i.test(
    error.message,
  );
}

type BackingObject = { storageNode: StorageNodeWithCredentials; relativePath: string };
type RenameTarget = { storageNode: StorageNodeWithCredentials; oldRelativePath: string; newRelativePath: string };

export async function createManagedFolder(input: BackingObject & { allowExisting?: boolean }) {
  return getStorageDriver(input.storageNode, "create").mkdir(input.relativePath, input.allowExisting);
}

export async function writeBackingObject(input: BackingObject & {
  content: string | Buffer;
  assertHeld?: () => void;
}) {
  input.assertHeld?.();
  return getStorageDriver(input.storageNode, "write").write(input.relativePath, input.content, input.assertHeld);
}

export async function readBackingObject(input: BackingObject & { maxBytes?: number }) {
  return getStorageDriver(input.storageNode, "read").read(input.relativePath, input.maxBytes);
}

/** An absent entry returns null. A failed probe must never imply that it is safe to overwrite. */
export async function statBackingObject(input: BackingObject) {
  return getStorageDriver(input.storageNode, "stat").stat(input.relativePath);
}

export async function deleteBackingObject(input: BackingObject & DeleteOptions & { tolerateMissing: boolean }) {
  const { storageNode, relativePath, tolerateMissing, ...options } = input;
  try {
    await getStorageDriver(storageNode, "delete").delete(relativePath, options);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (options.emptyOnly && (code === "ENOTEMPTY" || code === "EEXIST" || code === 18)) {
      throw new ConflictError(t("backend.storage.recycledDirectoryConflict"));
    }
    if (tolerateMissing && isMissingBackingObjectError(error)) return;
    throw error;
  }
}

export async function renameBackingObject(input: RenameTarget & { noReplace?: boolean }) {
  return getStorageDriver(input.storageNode, "rename").rename(input.oldRelativePath, input.newRelativePath, input.noReplace);
}

export async function moveBackingObject(input: RenameTarget) {
  return getStorageDriver(input.storageNode, "rename").move(input.oldRelativePath, input.newRelativePath);
}
