import { Prisma } from "@prisma/client";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";

/**
 * Re-roots every indexed row below a moved or renamed folder, recycle-bin rows included: their bytes moved with
 * the folder, and rows left at the old prefix would resurrect trashed files there and make "delete permanently"
 * a no-op. One UPDATE for the whole subtree, as the WebDAV MOVE does: a row per descendant inside the interactive
 * transaction hit Prisma's 5 s transaction timeout from a few thousand entries. PostgreSQL counts the prefix
 * length (code points, not UTF-16 units). The new prefix is concatenated as it is: storage paths refuse "\".
 */
export function rewriteIndexedSubtree(tx: Prisma.TransactionClient, input: {
  storageNodeId: string;
  oldPath: string;
  newPath: string;
  caseInsensitive: boolean;
}) {
  const oldPrefix = input.oldPath + "/";
  const newPrefix = input.newPath + "/";
  return tx.$executeRaw`
    UPDATE file_entries
    SET "relativePath" = ${newPrefix} || substring("relativePath" from length(${oldPrefix}::text) + 1),
        "updatedAt" = (now() AT TIME ZONE 'UTC')
    WHERE "storageNodeId" = ${input.storageNodeId}
      AND ${input.caseInsensitive
        ? Prisma.sql`lower("relativePath") LIKE ${`${escapeLikeLiteral(oldPrefix.toLowerCase())}%`} ESCAPE '\\'`
        : Prisma.sql`"relativePath" LIKE ${`${escapeLikeLiteral(oldPrefix)}%`} ESCAPE '\\'`}
  `;
}
