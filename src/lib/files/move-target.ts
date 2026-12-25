import {
  assertNotRecycled,
  isCaseInsensitiveStorageNode,
  joinStoragePath,
  type lockStorageMove,
  normalizeStorageRelativePath,
  normalizeStorageTargetDirectory,
  pathEquals,
  statBackingObject,
} from "@/lib/storage";
import type { SessionPayload } from "@/lib/auth/session";
import type { Claim } from "@/lib/job/claim-context";
import { apiCopy } from "@/lib/i18n/api-copy";
import { activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { NotFoundError } from "@/lib/errors";
import type { TFn } from "@/lib/i18n/core";
import { copyCandidateName } from "./copy-operation";
import { SSH_CONNECTION_SERVER_SELECT } from "@/lib/ssh/server-connection-select";
import type { MoveConflictPolicy, MoveFileActionState } from "./move-operation";

export const RETRY_WITH_NEW_NAME = Symbol("retry-with-new-name");

function findMoveSource(session: SessionPayload, fileEntryId: string) {
  // Team-scope the lookup so foreign-team fileEntryIds cannot be moved by id.
  // isDeleted:false matches rename/delete actions and blocks resurrecting trash via move.
  return prisma.fileEntry.findFirst({
    where: {
      id: fileEntryId,
      isDeleted: false,
      storageNode: activeCustomerTeamWhere(session),
    },
    select: {
      id: true,
      name: true,
      entryType: true,
      updatedAt: true,
      size: true,
      relativePath: true,
      storageNodeId: true,
      storageNode: {
        select: {
          id: true,
          driver: true,
          basePath: true,
          host: true,
          port: true,
          username: true,
          teamId: true,
          hostKeySha256: true,
          webdavConfigEncrypted: true,
          server: { select: SSH_CONNECTION_SERVER_SELECT },
        },
      },
    },
  });
}

export async function resolveMoveTarget(session: SessionPayload, input: { fileEntryId: string; targetDir: string }, tr: TFn, policy: MoveConflictPolicy | null) {
  const fileEntryId = input.fileEntryId.trim();
  const targetDir = input.targetDir.trim();

  if (!fileEntryId)
    return { error: tr("filesPage.move.errorMissingFile") } satisfies MoveFileActionState;
  if (!targetDir)
    return { error: tr("filesPage.move.errorEmptyTarget") } satisfies MoveFileActionState;

  const targetDirResult = normalizeStorageTargetDirectory(targetDir);
  if (!targetDirResult.ok) {
    return { error: targetDirResult.reason } satisfies MoveFileActionState;
  }

  const normalizedTargetDir = targetDirResult.path;

  const entry = await findMoveSource(session, fileEntryId);
  if (!entry) throw new NotFoundError(tr("filesPage.move.errorFileNotFound"));

  const joinedPath = joinStoragePath(normalizedTargetDir, entry.name);
  if (!joinedPath.ok) {
    return { error: joinedPath.reason } satisfies MoveFileActionState;
  }

  let newRelativePath = joinedPath.path;
  const normalizedCurrentPath = normalizeStorageRelativePath(
    entry.relativePath,
  );
  if (!normalizedCurrentPath.ok) {
    return {
      error: normalizedCurrentPath.reason,
    } satisfies MoveFileActionState;
  }
  const caseInsensitive = isCaseInsensitiveStorageNode(entry.storageNode);
  const sourceKey = caseInsensitive ? normalizedCurrentPath.path.toLowerCase() : normalizedCurrentPath.path;
  const targetKey = caseInsensitive ? newRelativePath.toLowerCase() : newRelativePath;
  if (sourceKey === targetKey) return { error: tr("filesPage.move.errorSamePath") };
  if (entry.entryType === "DIRECTORY" && targetKey.startsWith(`${sourceKey}/`)) {
    return { error: tr("filesPage.move.errorDescendant") };
  }
  if (policy === "rename") {
    // Keep both: the first "name (n)" nothing holds, in the index (the recycle bin included) or on the node.
    let free: string | null = null;
    for (let index = 0; index < 1000 && free === null; index++) {
      const candidate = joinStoragePath(normalizedTargetDir, copyCandidateName(entry.name, index, entry.entryType === "DIRECTORY"));
      if (!candidate.ok) return { error: candidate.reason } satisfies MoveFileActionState;
      const taken = await prisma.fileEntry.findFirst({
        where: { storageNodeId: entry.storageNodeId, relativePath: pathEquals(candidate.path, caseInsensitive), id: { not: fileEntryId } },
        select: { id: true },
      });
      if (!taken && !(await statBackingObject({ storageNode: entry.storageNode, relativePath: candidate.path }))) free = candidate.path;
    }
    if (free === null) return { error: apiCopy("apiCopy.files.op.names") } satisfies MoveFileActionState;
    newRelativePath = free;
  }
  return { entry, sourcePath: normalizedCurrentPath.path, newRelativePath, caseInsensitive };
}

export type MoveTarget = Extract<Awaited<ReturnType<typeof resolveMoveTarget>>, { entry: object }>;
export type LockedMove = {
  target: MoveTarget;
  claim?: Claim;
  lock: Awaited<ReturnType<typeof lockStorageMove>>;
  signal: AbortSignal;
};

export async function checkMoveConflict(
  { entry, sourcePath, newRelativePath, caseInsensitive }: MoveTarget, policy: MoveConflictPolicy | null, tr: TFn,
  assertHeld?: () => void,
): Promise<MoveFileActionState | typeof RETRY_WITH_NEW_NAME | undefined> {
  // Recycle-bin rows count as occupants too: their bytes are still on disk, the physical move would overwrite them,
  // and the unique index on the path covers them, so the index update would fail and move this file back.
  await assertNotRecycled(entry.storageNodeId, sourcePath, "write");
  // A file or folder of that name in the recycle bin steps aside (the move holds both paths); one in a recycled
  // folder above the destination refuses the move.
  await assertNotRecycled(entry.storageNodeId, newRelativePath, "create", entry.storageNode.driver, caseInsensitive, assertHeld);
  const findOccupant = () => prisma.fileEntry.findFirst({
    where: {
      storageNodeId: entry.storageNodeId,
      relativePath: pathEquals(newRelativePath, caseInsensitive),
      id: { not: entry.id },
    },
    select: { id: true, isDeleted: true },
  });
  const occupant = await findOccupant();

  if (occupant?.isDeleted) {
    if (policy === "rename") return RETRY_WITH_NEW_NAME;
    return { error: tr("filesPage.move.errorTargetInRecycleBin", { path: `/${newRelativePath}` }) };
  }
  if (!occupant && !await statBackingObject({ storageNode: entry.storageNode, relativePath: newRelativePath })) return;
  if (policy === "rename") return RETRY_WITH_NEW_NAME;
  if (policy === "skip") {
    return { skipped: true, success: tr("filesPage.move.skippedExisting", { path: `/${newRelativePath}` }) };
  }
  const error = tr("filesPage.move.errorTargetExists", { path: `/${newRelativePath}` });
  if (policy !== "overwrite") return { error };
  return { error, conflict: true, source: {
    storageNodeId: entry.storageNodeId, teamId: entry.storageNode.teamId, oldPath: entry.relativePath,
  } };
}
