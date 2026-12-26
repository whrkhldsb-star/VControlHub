import { getRuntimeSettingNumber } from "@/lib/settings/runtime";
import { rm } from "node:fs/promises";
import path from "node:path";
import { prisma } from "@/lib/db";
import { ValidationError } from "@/lib/errors";
import { logError } from "@/lib/logging";
import { fileVersionDir } from "@/lib/runtime/data-dirs";
import { t } from "@/lib/i18n/service-translations";

export function blobAbsolutePath(blobRelativePath: string): string {
  const base = path.resolve(fileVersionDir());
  const abs = path.resolve(base, blobRelativePath);
  if (!abs.startsWith(base + path.sep) && abs !== base) {
    throw new ValidationError(t("backend.storage.invalidVersionBlobPath"));
  }
  return abs;
}

export async function enforceRetention(fileEntryId: string, assertHeld?: () => void) {
  const keep = await getRuntimeSettingNumber("storage.fileVersionKeep");
  if (keep <= 0) return;
  const surplus = await prisma.fileVersion.findMany({
    where: { fileEntryId },
    orderBy: { versionNumber: "desc" },
    skip: keep,
    select: { id: true, blobRelativePath: true },
  });
  for (const row of surplus) {
    assertHeld?.();
    try {
      await rm(blobAbsolutePath(row.blobRelativePath), { force: true });
    } catch (err) {
      logError("file-version:blob-purge-failed", err);
    }
    await prisma.fileVersion.delete({ where: { id: row.id } }).catch(() => undefined);
  }
}

/**
 * Remove the version blobs of entries whose rows are already gone (their
 * FileVersion rows went with them by cascade): each entry's blobs live in
 * `<storageNodeId>/<fileEntryId>/`. Best-effort per entry.
 */
export async function purgeFileEntryVersionDirectories(storageNodeId: string, fileEntryIds: string[]): Promise<void> {
  if (!/^[A-Za-z0-9_-]+$/.test(storageNodeId)) return;
  for (const fileEntryId of fileEntryIds) {
    if (!/^[A-Za-z0-9_-]+$/.test(fileEntryId)) continue;
    await rm(blobAbsolutePath(path.posix.join(storageNodeId, fileEntryId)), { recursive: true, force: true }).catch((err) => {
      logError("file-version:blob-purge-on-delete-failed", err);
    });
  }
}

/**
 * Remove every version blob kept for a storage node: the node's directory
 * under FILE_VERSION_DIR (blobs live at `<storageNodeId>/<fileEntryId>/…`).
 * For a deleted node, whose version rows went with it by cascade.
 */
export async function purgeStorageNodeVersionBlobs(storageNodeId: string): Promise<void> {
  if (!/^[A-Za-z0-9_-]+$/.test(storageNodeId)) return;
  await rm(blobAbsolutePath(storageNodeId), { recursive: true, force: true });
}
