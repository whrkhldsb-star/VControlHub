import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { apiCopy } from "@/lib/i18n/api-copy";
import { prisma } from "@/lib/db";
import path from "node:path";
import { ValidationError } from "@/lib/errors";
import { moveSharePaths } from "@/lib/share-link/follow-path";

/** Hard cap for directory-descendant rewrites. Hitting the cap must fail closed. */
export const DIRECTORY_CHILD_REWRITE_LIMIT = 10_000;

// Prisma emits ILIKE for an insensitive equals, including its wildcard syntax.
export function sftpPathEquals(relativePath: string, caseInsensitive: boolean) {
  return caseInsensitive ? { equals: escapeLikeLiteral(relativePath), mode: "insensitive" as const } : relativePath;
}

export async function renameSftpIndex(
  storageNodeId: string,
  oldRelativePath: string,
  newRelativePath: string,
  isDirectory = false,
  caseInsensitive = false,
  preloadedChildren?: Array<{ id: string; relativePath: string }>,
) {
  const oldPrefix = oldRelativePath.endsWith("/")
    ? oldRelativePath
    : `${oldRelativePath}/`;
  const newPrefix = newRelativePath.endsWith("/")
    ? newRelativePath
    : `${newRelativePath}/`;
  const exactOld = sftpPathEquals(oldRelativePath, caseInsensitive);
  const prefixMode = caseInsensitive ? { mode: "insensitive" as const } : {};
  let children: Array<{ id: string; relativePath: string }> = [];
  if (isDirectory) {
    // Every descendant moves, recycle-bin rows included: the physical rename moves their bytes too. Left at the old
    // prefix they resurrected trashed files under the new name (a sync indexed them again) and "delete permanently"
    // removed nothing (isDeleted stays as it is; only the path changes).
    // Fail closed if the directory has more children than we can rewrite
    // in one pass — silent truncation would leave stale relativePath rows.
    children = preloadedChildren ?? await prisma.fileEntry.findMany({
      where: {
        storageNodeId,
        relativePath: { startsWith: escapeLikeLiteral(oldPrefix), ...prefixMode },
      },
      select: { id: true, relativePath: true },
      take: DIRECTORY_CHILD_REWRITE_LIMIT + 1,
    });
    if (children.length > DIRECTORY_CHILD_REWRITE_LIMIT) {
      throw new ValidationError(
        apiCopy("apiCopy.directory.has.too.many.indexed.children.to.rename.safely.limit.r.a9701b8f", { v0: String(DIRECTORY_CHILD_REWRITE_LIMIT) }),
      );
    }
  }

  // One transaction: a failure part-way (a duplicate path, a dropped connection) left some children at the new
  // prefix and the rest at the old one, with nothing rolled back.
  await prisma.$transaction(async (tx) => {
    // N+1 acceptable: non-uniform per-item writes (each row gets a computed relativePath)
    for (const child of children) {
      await tx.fileEntry.update({
        where: { id: child.id },
        data: {
          relativePath: newPrefix + child.relativePath.slice(oldPrefix.length),
        },
      });
    }
    await tx.fileEntry.updateMany({
      where: { storageNodeId, relativePath: exactOld },
      data: {
        relativePath: newRelativePath,
        name: path.posix.basename(newRelativePath),
      },
    });
    // Shares follow the renamed entry (and back, when this rolls a rename back).
    await moveSharePaths(tx, { storageNodeId, oldPath: oldRelativePath, newPath: newRelativePath, isDirectory, caseInsensitive });
  }, { timeout: 60_000 });
}

/** Whether the index holds anything, recycle bin included, at `relativePath` or below it. */
export async function sftpIndexHasPath(
  storageNodeId: string,
  relativePath: string,
  caseInsensitive = false,
): Promise<boolean> {
  const mode = caseInsensitive ? { mode: "insensitive" as const } : {};
  const taken = await prisma.fileEntry.findFirst({
    where: {
      storageNodeId,
      OR: [
        { relativePath: sftpPathEquals(relativePath, caseInsensitive) },
        { relativePath: { startsWith: escapeLikeLiteral(`${relativePath}/`), ...mode } },
      ],
    },
    select: { id: true },
  });
  return Boolean(taken);
}
