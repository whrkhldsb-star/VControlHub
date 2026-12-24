import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { MAX_STORAGE_PATH_BYTES } from "@/lib/storage";

type Subtree = { storageNodeId: string; oldPath: string; newPath: string; caseInsensitive: boolean };

const below = ({ storageNodeId, oldPath, caseInsensitive }: Subtree) => {
  const oldPrefix = oldPath + "/";
  return Prisma.sql`"storageNodeId" = ${storageNodeId}
      AND ${caseInsensitive
        ? Prisma.sql`lower("relativePath") LIKE ${`${escapeLikeLiteral(oldPrefix.toLowerCase())}%`} ESCAPE '\\'`
        : Prisma.sql`"relativePath" LIKE ${`${escapeLikeLiteral(oldPrefix)}%`} ESCAPE '\\'`}`;
};

/**
 * Re-roots every indexed row below a moved or renamed folder, recycle-bin rows included: their bytes moved with
 * the folder, and rows left at the old prefix would resurrect trashed files there and make "delete permanently"
 * a no-op. One UPDATE for the whole subtree, as the WebDAV MOVE does: a row per descendant inside the interactive
 * transaction hit Prisma's 5 s transaction timeout from a few thousand entries. PostgreSQL counts the prefix
 * length (code points, not UTF-16 units). The new prefix is concatenated as it is: storage paths refuse "\".
 */
export function rewriteIndexedSubtree(tx: Prisma.TransactionClient, input: Subtree) {
  const oldPrefix = input.oldPath + "/";
  const newPrefix = input.newPath + "/";
  return tx.$executeRaw`
    UPDATE file_entries
    SET "relativePath" = ${newPrefix} || substring("relativePath" from length(${oldPrefix}::text) + 1),
        "updatedAt" = (now() AT TIME ZONE 'UTC')
    WHERE ${below(input)}
  `;
}

/**
 * Refuses a new place for a folder where a path below it would grow past what the index holds: every operation on
 * it would then refuse that path. One aggregate however many entries the folder has; a longer path below is the only
 * thing a folder allowed at its new place can still be refused for (see the storage DOMAIN, invariant 4).
 */
export async function assertSubtreeFits(input: Subtree) {
  const [row] = await prisma.$queryRaw<{ bytes: number | null }[]>`
    SELECT max(octet_length("relativePath"))::int AS bytes FROM file_entries WHERE ${below(input)}
  `;
  const grows = Buffer.byteLength(input.newPath) - Buffer.byteLength(input.oldPath);
  if (row?.bytes != null && row.bytes + grows > MAX_STORAGE_PATH_BYTES) throw new ValidationError(t("backend.storagePath.tooLong"));
}
