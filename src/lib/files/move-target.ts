import {
  assertNotRecycled,
  isCaseInsensitiveStorageNode,
  joinStoragePath,
  type lockStorageMove,
  normalizeStorageRelativePath,
  normalizeStorageTargetDirectory,
  pathEquals,
  releaseStaleRecycleHold,
  statBackingObject,
} from "@/lib/storage";
import type { SessionPayload } from "@/lib/auth/session";
import type { Claim } from "@/lib/job/claim-context";
import { apiCopy } from "@/lib/i18n/api-copy";
import { teamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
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
      storageNode: {
        ...teamWhere(session),
      },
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

export async function resolveMoveTarget(session: SessionPayload, formData: FormData, tr: TFn, policy: MoveConflictPolicy | null) {
  const fileEntryId = String(formData.get("fileEntryId") ?? "").trim();
  const targetDir = String(formData.get("targetDir") ?? "").trim();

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
  if (!entry)
    return { error: tr("filesPage.move.errorFileNotFound") } satisfies MoveFileActionState;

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
): Promise<MoveFileActionState | typeof RETRY_WITH_NEW_NAME | undefined> {
  // 检查目标路径是否已存在。必须同时考虑软删除（回收站）行：物理 move 会
  // 直接覆盖目标位置的字节，而软删行的物理文件仍在磁盘上。若只查 isDeleted:false，
  // move 会覆盖并永久销毁回收站里同名文件的字节，之后 DB 更新还会撞唯一约束
  // （@@unique 覆盖软删行）触发补偿把本文件移回——净结果是回收站文件被静默清空。
  await assertNotRecycled(entry.storageNodeId, sourcePath, "write");
  const findOccupant = () => prisma.fileEntry.findFirst({
    where: {
      storageNodeId: entry.storageNodeId,
      relativePath: pathEquals(newRelativePath, caseInsensitive),
      id: { not: entry.id },
    },
    select: { id: true, isDeleted: true },
  });
  let occupant = await findOccupant();
  // A recycle-bin row an old directory sync left for a file that was already gone holds nothing and is let
  // go; one made by a delete in the hub still has its bytes and keeps the destination.
  if (occupant?.isDeleted && await releaseStaleRecycleHold(entry.storageNodeId, newRelativePath, caseInsensitive)) occupant = await findOccupant();

  if (occupant?.isDeleted) {
    if (policy === "rename") return RETRY_WITH_NEW_NAME;
    return { error: tr("filesPage.move.errorTargetInRecycleBin", { path: `/${newRelativePath}` }) };
  }
  if (!occupant) {
    await assertNotRecycled(entry.storageNodeId, newRelativePath, "write");
    if (!await statBackingObject({ storageNode: entry.storageNode, relativePath: newRelativePath })) return;
  }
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
