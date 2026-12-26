import path from "node:path";
import { isUniqueViolation, prisma } from "@/lib/db";
import type { Prisma } from "@prisma/client";
import { ConflictError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import type { validateStorageFileIndex } from "./schema";

export const previousFileIndexFields = {
  id: true, updatedAt: true, entryType: true, isDeleted: true,
  name: true, size: true, mimeType: true, checksumSha256: true,
} as const;
type PreviousFileIndex = Prisma.FileEntryGetPayload<{ select: typeof previousFileIndexFields }>;

/** Called with the path locked. A publish failure may only compensate the row written by this caller. */
export async function writeFileIndex(
  index: ReturnType<typeof validateStorageFileIndex>,
  previous: PreviousFileIndex | null,
  options: { refuseExisting?: boolean; assertHeld?: () => void } = {},
) {
  const target = { storageNodeId: index.storageNodeId, relativePath: index.relativePath };
  const data = {
    name: index.name, entryType: index.entryType, mimeType: index.mimeType || null,
    size: BigInt(index.size), checksumSha256: null,
  };
  const select = { id: true, updatedAt: true } as const;
  if (!previous) {
    try {
      options.assertHeld?.();
      const written = await prisma.fileEntry.create({ data: { ...target, ...data }, select });
      return () => prisma.fileEntry.deleteMany({ where: { ...written, ...target, isDeleted: false } });
    } catch (error) {
      if (!isUniqueViolation(error) || options.refuseExisting) throw error;
      previous = await prisma.fileEntry.findFirst({ where: target, select: previousFileIndexFields });
      if (!previous) throw error;
    }
  }
  const { id, updatedAt, isDeleted, entryType, name, size, mimeType, checksumSha256 } = previous;
  if (options.refuseExisting || isDeleted || entryType === "DIRECTORY") {
    throw new ConflictError(t("backend.storage.editableFileUpdatedByOther"));
  }
  const identity = { id, ...target, isDeleted: false, entryType: "FILE" as const };
  options.assertHeld?.();
  const written = await prisma.fileEntry.update({ where: { ...identity, updatedAt }, data, select });
  return () => prisma.fileEntry.updateMany({
    where: { ...identity, updatedAt: written.updatedAt },
    data: { entryType, name, size, mimeType, checksumSha256, updatedAt },
  });
}

/** What is known of a published file's bytes: their checksum with the version it was taken of, or nothing. */
export type PublishedContent = { checksum: string; version: string | null } | "unhashed";

/**
 * The index row of a file just published at a path, the one thing every writer does after publishing. A checksum is
 * written only with the version it describes, so that no checksum can speak for other bytes. `occupant` is the row
 * the file replaced, bound to the state the writer read of it; without one the row at the path is written or created.
 */
export function indexPublishedFile(tx: Pick<Prisma.TransactionClient, "fileEntry">, file: {
  storageNodeId: string;
  relativePath: string;
  occupant?: { id: string; updatedAt?: Date; name?: string };
  size: number | bigint | null;
  mimeType?: string | null;
  content: PublishedContent;
}) {
  const { storageNodeId, relativePath, occupant, content } = file;
  const data = {
    entryType: "FILE" as const, size: file.size === null ? null : BigInt(file.size), mimeType: file.mimeType,
    ...(content === "unhashed" || content.version === null
      ? { checksumSha256: null, storageVersion: null }
      : { checksumSha256: content.checksum, storageVersion: content.version }),
  };
  const select = { id: true } as const;
  if (occupant) {
    const binding = occupant.updatedAt ? { updatedAt: occupant.updatedAt, isDeleted: false } : {};
    return tx.fileEntry.update({ where: { id: occupant.id, storageNodeId, ...binding }, data: { ...data, name: occupant.name }, select });
  }
  return tx.fileEntry.upsert({
    where: { storageNodeId_relativePath: { storageNodeId, relativePath } },
    create: { storageNodeId, relativePath, name: path.posix.basename(relativePath), ...data },
    update: data,
    select,
  });
}
