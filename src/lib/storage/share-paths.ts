import type { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { BusinessError } from "@/lib/errors";
import { serviceT } from "@/lib/i18n/service-locale";
import { pathEquals, pathStartsWith } from "./path-filter";

type ShareLinkClient = Pick<Prisma.TransactionClient, "shareLink">;

const MAX_FOLLOWED_SHARES = 10_000;

/**
 * Shares name a path. When a file or directory gets a new path (moved,
 * renamed, or moved over WebDAV), its live shares follow it: left at the old
 * path they broke, and served whatever was later created there (a link given
 * out for one document handed out its replacement).
 */
export async function moveSharePaths(db: ShareLinkClient, input: {
  storageNodeId: string;
  oldPath: string;
  newPath: string;
  isDirectory: boolean;
  caseInsensitive?: boolean;
}): Promise<number> {
  const oldPrefix = `${input.oldPath}/`;
  const newPrefix = `${input.newPath}/`;
  const mode = input.caseInsensitive ? { mode: "insensitive" as const } : {};
  const shares = await db.shareLink.findMany({
    where: {
      storageNodeId: input.storageNodeId,
      revokedAt: null,
      OR: [
        { path: input.caseInsensitive ? { equals: escapeLikeLiteral(input.oldPath), mode: "insensitive" as const } : input.oldPath },
        ...(input.isDirectory ? [{ path: { startsWith: escapeLikeLiteral(oldPrefix), ...mode } }] : []),
      ],
    },
    select: { id: true, path: true },
    take: MAX_FOLLOWED_SHARES + 1,
  });
  if (shares.length > MAX_FOLLOWED_SHARES) {
    const t = await serviceT();
    throw new BusinessError(t("backend.storageHardening.files.tooManyShares"));
  }
  const matchesExact = (p: string) =>
    input.caseInsensitive ? p.toLowerCase() === input.oldPath.toLowerCase() : p === input.oldPath;
  for (const share of shares) {
    await db.shareLink.update({
      where: { id: share.id },
      data: { path: matchesExact(share.path) ? input.newPath : newPrefix + share.path.slice(oldPrefix.length) },
    });
  }
  return shares.length;
}

export async function findAffectedShareIds(input: {
  storageNodeId: string;
  relativePath: string;
  isDirectory: boolean;
  caseInsensitive?: boolean;
}): Promise<string[]> {
  const shares = await prisma.shareLink.findMany({
    where: {
      storageNodeId: input.storageNodeId,
      revokedAt: null,
      OR: [
        { path: pathEquals(input.relativePath, !!input.caseInsensitive) },
        ...(input.isDirectory
          ? [{ path: pathStartsWith(`${input.relativePath}/`, !!input.caseInsensitive) }]
          : []),
        { entryType: "DIRECTORY" },
      ],
    },
    select: { id: true, path: true, entryType: true },
  });
  const norm = (value: string) => (input.caseInsensitive ? value.toLowerCase() : value);
  const target = norm(input.relativePath);
  return shares
    .filter((share) => {
      const sharePath = norm(share.path);
      return (
        sharePath === target ||
        (input.isDirectory && sharePath.startsWith(`${target}/`)) ||
        (share.entryType === "DIRECTORY" &&
          target.startsWith(`${sharePath.replace(/\/+$/, "")}/`))
      );
    })
    .map((share) => share.id);
}
