import type { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";

/**
 * How a LOCAL / SFTP directory sync reconciles the index with what is really
 * there (S3-P1-2).
 *
 * `isDeleted = true` is the recycle bin: a row the hub itself deleted, whose
 * bytes are still in place to be restored. A directory sync used to write the
 * same flag for a file that had simply gone (cron, logrotate, `rm` over ssh),
 * so the recycle bin filled with entries nothing could restore and the name
 * could not be used again. It now does what the WebDAV sync does: the stale
 * index row is removed, and a file that comes back is indexed afresh.
 */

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
