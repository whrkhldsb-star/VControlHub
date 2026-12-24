import type { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { t } from "@/lib/i18n/service-translations";
import { createLogger } from "@/lib/logging";

const logger = createLogger("storage:sync");

/**
 * How a LOCAL / SFTP directory sync reconciles the index with what is really
 * there.
 *
 * `isDeleted = true` is the recycle bin: a row the hub itself deleted, whose
 * bytes are still in place to be restored. A directory sync used to write the
 * same flag for a file that had simply gone (cron, logrotate, `rm` over ssh),
 * so the recycle bin filled with entries nothing could restore and the name
 * could not be used again. It now does what the WebDAV sync does: the stale
 * index row is removed, and a file that comes back is indexed afresh.
 */

/**
 * Whether the index of a node's root is kept although the listing of that root shows nothing.
 * Returns what to tell the user when it is (and logs it), null when the listing may be acted on.
 *
 * A disk that is not mounted, a network export that went away, an SFTP account that landed in a fresh home:
 * each lists as an empty directory that reads without any error. A sync took that listing for the truth and
 * removed every index row of the node, and with the rows went what hangs on them by cascade and is not on
 * any disk: the favourites and tags people had set (file preferences), and the checksums recorded on the
 * rows. The files were all still there once the disk was back.
 *
 * So an empty root is not believed while the index still has live entries in it. The cost is small: a root
 * that really was emptied outside the hub keeps its rows until anything is put into it, at which point the
 * listing is no longer empty and the sync reconciles as usual. Folders below the root are not held back: a
 * mount that is gone empties the root, while an emptied subfolder is an ordinary thing to find.
 */
export function keptIndexOfEmptyRoot(input: {
  storageNodeId: string;
  driver: string;
  /** The synced folder, relative to the node's root ("" for the root itself). */
  directory: string;
  /** Entries of the listing the index can hold. */
  listed: number;
  /** Live (not recycled) index rows directly in the folder. */
  liveIndexed: number;
}): string | null {
  if (input.directory !== "" || input.listed > 0 || input.liveIndexed <= 0) return null;
  logger.warn("storage root listed as empty while its index has live entries: index kept, nothing pruned", {
    storageNodeId: input.storageNodeId, driver: input.driver, liveIndexed: input.liveIndexed,
  });
  return t("backend.storage.syncEmptyRootKept", { count: input.liveIndexed });
}

/** Allowance for clock difference between the database host and the host the files are on. */
export const TOMBSTONE_REVIVE_SKEW_MS = 5 * 60_000;

/** Rows per statement: each carries an id and a timestamp, far below the 32,767 bind-parameter limit. */
const RECONCILE_BATCH_SIZE = 500;

export type ReconcileRow = { id: string; relativePath: string; entryType: string; updatedAt: Date };

/**
 * A recycle-bin row no hub delete bound to its storage root. A LOCAL delete
 * always records the root it was made on; a row without one was written by the
 * old directory sync (or a release before bindings), not by someone deleting a
 * file in the file manager on LOCAL. SFTP deletes record no root either, which
 * is why being unbound is never enough on its own — see {@link shouldReviveTombstone}.
 */
export function isUnboundTombstone(row: { isDeleted: boolean; deletedAgentRoot?: string | null }): boolean {
  // Strictly null: a row whose binding was not read is not known to be unbound, and is left alone.
  return row.isDeleted && row.deletedAgentRoot === null;
}

/**
 * Whether a sync may put an unbound recycle-bin row back because the file is
 * there again.
 *
 * A file the hub recycled stays exactly where it was, untouched, so it is
 * older than its recycle-bin row. Only an object written after the row was —
 * created again, replaced, restored from a backup — is evidence that this is
 * not the content the row is holding. Without that evidence the row stays in
 * the recycle bin, as it must for a real hub delete.
 */
export function shouldReviveTombstone(
  row: { isDeleted: boolean; deletedAgentRoot?: string | null; updatedAt: Date },
  backingWrittenAtMs: number | null | undefined,
): boolean {
  if (!isUnboundTombstone(row) || !(row.updatedAt instanceof Date)) return false;
  if (typeof backingWrittenAtMs !== "number" || !Number.isFinite(backingWrittenAtMs) || backingWrittenAtMs <= 0) return false;
  return backingWrittenAtMs > row.updatedAt.getTime() + TOMBSTONE_REVIVE_SKEW_MS;
}

/** The write that turns a revivable recycle-bin row back into a live one. Guarded so a real delete racing it wins. */
export function reviveTombstoneWhere(row: { id: string; updatedAt: Date }) {
  return { id: row.id, isDeleted: true, deletedAgentRoot: null, updatedAt: row.updatedAt } as const;
}

type IndexedContent = { name: string; entryType: string; mimeType: string | null; size: bigint | null; checksumSha256: string | null; storageVersion: string | null };
type ListedContent = { name: string; entryType: "FILE" | "DIRECTORY"; mimeType: string | null; size: bigint | null; storageVersion: string | null };

/**
 * What a listing changes on a live index row, or null when the row already says it. Another size or kind, or a version
 * other than the one the row's checksum was taken of, is other content: the checksum goes, and with it the version it
 * belonged to. `recordVersion` writes the listed version anyway: WebDAV and the file Agent pin deletes to it.
 */
export function indexRowChange(existing: IndexedContent, listed: ListedContent, recordVersion = false) {
  const contentChanged = existing.size !== listed.size || existing.entryType !== listed.entryType ||
    Boolean(existing.checksumSha256) && (!listed.storageVersion || listed.storageVersion !== existing.storageVersion);
  const versionChanged = recordVersion && (existing.storageVersion ?? null) !== listed.storageVersion;
  if (!contentChanged && !versionChanged && existing.name === listed.name && existing.mimeType === listed.mimeType) return null;
  const { name, entryType, mimeType, size, storageVersion } = listed;
  return {
    name, entryType, mimeType, size,
    ...(recordVersion ? { storageVersion } : {}),
    ...(contentChanged ? { checksumSha256: null, ...(recordVersion ? {} : { storageVersion: null }) } : {}),
  };
}

/** The content behind a revived row is not the content its checksum or version described. */
export const REVIVED_TOMBSTONE_DATA = { isDeleted: false, deleteBatchId: null, checksumSha256: null, storageVersion: null } as const;

/**
 * Remove recycle-bin rows that hold nothing: no hub delete bound them to a storage root, and a complete
 * listing of their folder does not have the object. These are what the old directory sync left behind for
 * files removed outside the hub (and, on SFTP, a recycled file whose bytes were later removed on the remote):
 * nothing can be restored from them, so they only cluttered the recycle bin and reserved the name. Rows with
 * saved versions are kept. Returns how many were removed.
 */
export async function removeEmptyTombstones(input: {
  storageNodeId: string;
  /** Recycle-bin rows of the listed folder that the listing does not have. */
  empty: Array<ReconcileRow & { deletedAgentRoot: string | null }>;
  caseInsensitive?: boolean;
  db?: Pick<Prisma.TransactionClient, "fileEntry">;
}): Promise<number> {
  const db = input.db ?? prisma;
  // Strictly null: a row whose binding was not read is not known to be unbound.
  const rows = input.empty.filter((row) => row.deletedAgentRoot === null);
  let removed = 0;
  for (let offset = 0; offset < rows.length; offset += RECONCILE_BATCH_SIZE) {
    const batch = rows.slice(offset, offset + RECONCILE_BATCH_SIZE);
    const result = await db.fileEntry.deleteMany({
      where: {
        storageNodeId: input.storageNodeId, isDeleted: true, deletedAgentRoot: null,
        OR: batch.map((row) => ({ id: row.id, updatedAt: row.updatedAt })),
        versions: { none: {} },
      },
    });
    removed += result.count;
  }
  // A folder that is gone took what was recycled inside it along.
  for (const directory of rows.filter((row) => row.entryType === "DIRECTORY")) {
    const result = await db.fileEntry.deleteMany({
      where: {
        storageNodeId: input.storageNodeId, isDeleted: true, deletedAgentRoot: null,
        relativePath: {
          startsWith: escapeLikeLiteral(`${directory.relativePath}/`),
          ...(input.caseInsensitive ? { mode: "insensitive" as const } : {}),
        },
        versions: { none: {} },
      },
    });
    removed += result.count;
  }
  return removed;
}

/**
 * Remove the index rows of entries a complete listing no longer has.
 *
 * Only live rows, only as they were read (`updatedAt` unchanged), and never a
 * row with saved versions or indexed children: those are kept, and counted in
 * `retained`, so history is not thrown away by a sync (the entry stays listed
 * and a saved version can still be put back). Everything indexed below
 * a directory that is gone is gone with it — left behind, those rows would turn
 * up in search under a folder that does not exist. Recycle-bin rows are never
 * touched here.
 */
export async function removeMissingIndexRows(input: {
  checkDeadline?: () => void;
  storageNodeId: string;
  stale: ReconcileRow[];
  /** Rows written at or after this moment were indexed while the listing ran and are not stale. */
  listedAt: Date;
  caseInsensitive?: boolean;
  db?: Pick<Prisma.TransactionClient, "fileEntry">;
}): Promise<{ deleted: number; retained: number }> {
  const db = input.db ?? prisma;
  const { storageNodeId, stale, listedAt } = input;
  if (stale.length === 0) return { deleted: 0, retained: 0 };

  for (const directory of stale.filter((row) => row.entryType === "DIRECTORY")) {
    input.checkDeadline?.();
    await db.fileEntry.deleteMany({
      where: {
        storageNodeId,
        isDeleted: false,
        updatedAt: { lt: listedAt },
        relativePath: {
          startsWith: escapeLikeLiteral(`${directory.relativePath}/`),
          ...(input.caseInsensitive ? { mode: "insensitive" as const } : {}),
        },
        versions: { none: {} },
      },
    });
  }

  let deleted = 0;
  for (let offset = 0; offset < stale.length; offset += RECONCILE_BATCH_SIZE) {
    input.checkDeadline?.();
    const batch = stale.slice(offset, offset + RECONCILE_BATCH_SIZE);
    const result = await db.fileEntry.deleteMany({
      where: {
        storageNodeId,
        isDeleted: false,
        // Rechecked here: a row rewritten since it was read is not stale.
        OR: batch.map((row) => ({ id: row.id, updatedAt: row.updatedAt })),
        versions: { none: {} },
        children: { none: {} },
      },
    });
    deleted += result.count;
  }
  return { deleted, retained: stale.length - deleted };
}
