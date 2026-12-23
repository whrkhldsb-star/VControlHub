import { prisma } from "@/lib/db";

/** How long before a folder's delete a delete below it still counts as part of taking the folder apart. */
export const FOLDER_DELETE_JOIN_WINDOW_MS = 10 * 60_000;

/**
 * A mounted drive, rclone or davfs2 deletes a folder file by file and then the folder, each request its own delete
 * with its own batch: the bin held hundreds of entries, an empty folder among them, and none could be restored
 * before its folder. Once the folder is in the bin, what the same account deleted below it within the window joins
 * the folder's batch, so the bin lists the folder once and restoring it brings everything back.
 *
 * Who deleted a row and when are on the record its delete wrote (`storage.file_delete` names the batch's root entry,
 * written before the delete returns). A delete made before the window or by someone else stays an entry of its own,
 * and so does a batch holding a recycled object that stepped aside for a new one of its name: it lies under a hidden
 * name and comes back through its own restore. One statement; the bin's order (`updatedAt`) is left as it was.
 * Returns the number of rows that joined.
 */
export async function joinRecentDeletesBelow(input: {
  storageNodeId: string;
  folderEntryId: string;
  userId: string;
  caseInsensitive: boolean;
  now?: Date;
}): Promise<number> {
  const since = new Date((input.now ?? new Date()).getTime() - FOLDER_DELETE_JOIN_WINDOW_MS);
  return prisma.$executeRaw`
    WITH folder AS (
      SELECT f."relativePath", f."deleteBatchId" FROM file_entries f
      WHERE f.id = ${input.folderEntryId} AND f."storageNodeId" = ${input.storageNodeId}
        AND f."isDeleted" AND f."entryType" = 'DIRECTORY' AND f."deleteBatchId" IS NOT NULL
    ), joining AS (
      SELECT DISTINCT root."deleteBatchId" AS batch
      FROM audit_logs l
      JOIN file_entries root ON root.id = l.detail->>'entryId'
      CROSS JOIN folder
      WHERE l."actorId" = ${input.userId} AND l.action = 'storage.file_delete' AND l."createdAt" >= ${since}
        AND root."storageNodeId" = ${input.storageNodeId} AND root."isDeleted"
        AND root."deleteBatchId" IS NOT NULL AND root."deleteBatchId" <> folder."deleteBatchId"
        AND CASE WHEN ${input.caseInsensitive}
          THEN starts_with(lower(root."relativePath"), lower(folder."relativePath") || '/')
          ELSE starts_with(root."relativePath", folder."relativePath" || '/') END
        AND NOT EXISTS (SELECT 1 FROM file_entries parked WHERE parked."storageNodeId" = ${input.storageNodeId}
          AND parked."deleteBatchId" = root."deleteBatchId" AND parked."recycledFromName" IS NOT NULL)
    )
    UPDATE file_entries e SET "deleteBatchId" = folder."deleteBatchId"
    FROM folder, joining
    WHERE e."storageNodeId" = ${input.storageNodeId} AND e."isDeleted" AND e."deleteBatchId" = joining.batch`;
}
