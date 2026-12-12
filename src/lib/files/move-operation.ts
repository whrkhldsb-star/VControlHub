import { isCaseInsensitiveStorageNode } from "@/lib/storage/path-utils";
import { storageDriverCapabilities } from "@/lib/storage/drivers/capabilities";
import { Prisma } from "@prisma/client";
import { moveMeasurement } from "@/lib/storage/move-capacity";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { pathEquals, pathStartsWith } from "@/lib/storage/path-filter";
import type { SessionPayload } from "@/lib/auth/session";
import { auditUserAction } from "@/lib/audit/service";
import { lockStorageMove } from "@/lib/storage/mutation-lock";
import { apiCopy } from "@/lib/i18n/api-copy";
import { teamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { assertStorageAccess, getStorageAccessCapabilities, getStorageAccessCapabilityKey, releaseStorageQuotaGuard, type StorageAccessDecision } from "@/lib/storage/access-control";
import { guessContentType } from "@/lib/http/mime-types";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import { BusinessError, ForbiddenError } from "@/lib/errors";
import { assertNotRecycled, releaseStaleRecycleHold } from "@/lib/storage/archive-access";
import { moveBackingObject, statBackingObject } from "@/lib/storage/fs-backend";
import { serviceT } from "@/lib/i18n/service-locale";
import type { Locale } from "@/lib/i18n/core";
import {
  joinStoragePath,
  normalizeStorageRelativePath,
  normalizeStorageTargetDirectory,
} from "@/lib/storage/path-utils";
import { getErrorMessage } from "@/lib/http/error-message";
import { FileOperationUncertainError } from "./operation-schema";
import { copyCandidateName } from "./copy-operation";
import { AdvisoryLockBusyError } from "@/lib/concurrency/advisory-lock";
import { STORAGE_SSH_SERVER_SELECT } from "@/lib/storage/ssh-credentials";
import { moveSharePaths } from "@/lib/share-link/follow-path";

export type MoveFileActionState = {
  error?: string;
  success?: string;
  needsReconcile?: boolean;
  /** Nothing was moved: another operation holds one of the paths. Worth trying again. */
  busy?: boolean;
  /** Nothing was moved: the destination has an item of this name and the policy is to skip it. */
  skipped?: boolean;
} & (
  | { conflict?: false }
  /** The overwrite path needs the source owner even for an administrator viewing all customers. */
  | { conflict: true; source: { storageNodeId: string; teamId: string | null; oldPath: string } }
);

/** What a move does when the destination already has an item of that name. Without one it is refused. */
export type MoveConflictPolicy = "rename" | "skip" | "overwrite";

const RETRY_WITH_NEW_NAME = Symbol("retry-with-new-name");

export async function executeMoveFile(
  session: SessionPayload,
  formData: FormData,
  locale?: Locale,
  options: { lockWaitMs?: number } = {},
): Promise<MoveFileActionState> {
  // "Keep both" picks a free name before the paths are locked. When that name
  // is taken by the time the lock is held, nothing has moved: pick again.
  for (let attempt = 0; attempt < 4; attempt++) {
    const outcome = await moveOnce(session, formData, locale, options);
    if (outcome !== RETRY_WITH_NEW_NAME) return outcome;
  }
  return { error: apiCopy("apiCopy.files.op.busy"), busy: true };
}

/** Lower-cased extension of a file name, "" when there is none. */
function fileExtension(name: string): string {
  const index = name.lastIndexOf(".");
  return index > 0 ? name.slice(index + 1).toLowerCase() : "";
}

async function moveOnce(
  session: SessionPayload,
  formData: FormData,
  locale: Locale | undefined,
  options: { lockWaitMs?: number },
): Promise<MoveFileActionState | typeof RETRY_WITH_NEW_NAME> {
  const tr = await serviceT(locale);
  const requestedPolicy = String(formData.get("conflictPolicy") ?? "");
  const policy: MoveConflictPolicy | null =
    requestedPolicy === "rename" || requestedPolicy === "skip" || requestedPolicy === "overwrite" ? requestedPolicy : null;
  let release: (() => Promise<void>) | null = null;
  // Held from the destination quota check until the move is recorded.
  let destinationAccess: StorageAccessDecision | null = null;
  try {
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

    // Team-scope the lookup so foreign-team fileEntryIds cannot be moved by id.
    // isDeleted:false matches rename/delete actions and blocks resurrecting trash via move.
    const entry = await prisma.fileEntry.findFirst({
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
            server: { select: STORAGE_SSH_SERVER_SELECT },
          },
        },
      },
    });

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
    if (policy === "rename" && newRelativePath !== entry.relativePath) {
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

    const moveLock = await lockStorageMove(entry.storageNodeId, normalizedCurrentPath.path, newRelativePath, { operationWaitMs: options.lockWaitMs });
    release = moveLock.release;
    const current = await prisma.fileEntry.findFirst({ where: { id: fileEntryId, isDeleted: false }, select: { relativePath: true } });
    if (!current || current.relativePath !== entry.relativePath) throw new Error(apiCopy("apiCopy.files.op.changed"));

    // Require BOTH read and write on source, plus write on destination.
    // Write-only source access (drop box) must not allow moving files out into
    // a readable destination to exfiltrate their contents.
    const sourceReadAccess = await assertStorageAccess({
      session,
      storageNodeId: entry.storageNodeId,
      relativePath: normalizedCurrentPath.path,
      operation: "read",
    });
    if (!sourceReadAccess.allowed) {
      return {
        error: storageAccessDeniedCopy(sourceReadAccess.reason, locale),
      } satisfies MoveFileActionState;
    }
    const sourceAccess = await assertStorageAccess({
      session,
      storageNodeId: entry.storageNodeId,
      relativePath: normalizedCurrentPath.path,
      operation: "write",
    });
    if (!sourceAccess.allowed) {
      return {
        error: storageAccessDeniedCopy(sourceAccess.reason, locale),
      } satisfies MoveFileActionState;
    }

    // What arrives counts against the destination's per-file limit and quota,
    // as an upload there would (bytes already under the same grant excepted).
    const movedBytes = entry.size ?? BigInt(0);
    destinationAccess = await assertStorageAccess({
      session,
      storageNodeId: entry.storageNodeId,
      relativePath: newRelativePath,
      operation: "write",
      writeBytes: movedBytes,
      largestFileBytes: movedBytes,
      quotaLock: moveLock,
      measureMove: moveMeasurement(entry.storageNode, entry),
      movedFrom: normalizedCurrentPath.path,
    });

    if (!destinationAccess.allowed) {
      return {
        error: storageAccessDeniedCopy(destinationAccess.reason, locale),
      } satisfies MoveFileActionState;
    }

    if (newRelativePath === entry.relativePath) {
      return { error: tr("filesPage.move.errorSamePath") } satisfies MoveFileActionState;
    }

    if (entry.entryType === "DIRECTORY" && newRelativePath.startsWith(`${normalizedCurrentPath.path}/`)) {
      return { error: tr("filesPage.move.errorDescendant") } satisfies MoveFileActionState;
    }

    // 检查目标路径是否已存在。必须同时考虑软删除（回收站）行：物理 move 会
    // 直接覆盖目标位置的字节，而软删行的物理文件仍在磁盘上。若只查 isDeleted:false，
    // move 会覆盖并永久销毁回收站里同名文件的字节，之后 DB 更新还会撞唯一约束
    // （@@unique 覆盖软删行）触发补偿把本文件移回——净结果是回收站文件被静默清空。
    await assertNotRecycled(entry.storageNodeId, normalizedCurrentPath.path, "write");
    const findOccupant = () => prisma.fileEntry.findFirst({
      where: {
        storageNodeId: entry.storageNodeId,
        relativePath: pathEquals(newRelativePath, caseInsensitive),
        id: { not: fileEntryId },
      },
      select: { id: true, isDeleted: true },
    });
    let occupant = await findOccupant();
    // A recycle-bin row an old directory sync left for a file that was already gone holds nothing and is let
    // go; one made by a delete in the hub still has its bytes and keeps the destination.
    if (occupant?.isDeleted && await releaseStaleRecycleHold(entry.storageNodeId, newRelativePath, caseInsensitive)) occupant = await findOccupant();

    const targetExists = (): MoveFileActionState => {
      const error = tr("filesPage.move.errorTargetExists", { path: `/${newRelativePath}` });
      if (policy !== "overwrite") return { error };
      return { error, conflict: true, source: {
        storageNodeId: entry.storageNodeId, teamId: entry.storageNode.teamId, oldPath: entry.relativePath,
      } };
    };
    if (occupant) {
      if (policy === "rename") return RETRY_WITH_NEW_NAME;
      if (!occupant.isDeleted && policy === "skip") {
        return { skipped: true, success: tr("filesPage.move.skippedExisting", { path: `/${newRelativePath}` }) } satisfies MoveFileActionState;
      }
      if (!occupant.isDeleted) return targetExists();
      return { error: tr("filesPage.move.errorTargetInRecycleBin", { path: `/${newRelativePath}` }) };
    }

    await assertNotRecycled(entry.storageNodeId, newRelativePath, "write");
    if (await statBackingObject({ storageNode: entry.storageNode, relativePath: newRelativePath })) {
      // Something sits there that the index has not listed yet.
      if (policy === "rename") return RETRY_WITH_NEW_NAME;
      if (policy === "skip") {
        return { skipped: true, success: tr("filesPage.move.skippedExisting", { path: `/${newRelativePath}` }) } satisfies MoveFileActionState;
      }
      return targetExists();
    }
    const descendants = entry.entryType === "DIRECTORY" ? await prisma.fileEntry.findMany({
      where: { storageNodeId: entry.storageNodeId, relativePath: pathStartsWith(`${entry.relativePath}/`, caseInsensitive) },
      select: { id: true, relativePath: true }, take: 10001,
    }) : [];
    if (descendants.length > 10000) {
      throw new BusinessError(tr("backend.storageHardening.files.tooManyChildren"));
    }
    if (descendants.length > 0) {
      // Source (read + write) and destination (write) of every descendant in
      // ONE batched check, as the delete path does.
      const sourceTargets = descendants.map((child) => ({
        storageNodeId: entry.storageNodeId,
        relativePath: child.relativePath,
      }));
      const destTargets = descendants.map((child) => ({
        storageNodeId: entry.storageNodeId,
        relativePath: newRelativePath + child.relativePath.slice(entry.relativePath.length),
      }));
      const capabilities = await getStorageAccessCapabilities({
        session,
        targets: [...sourceTargets, ...destTargets],
      });
      for (const target of sourceTargets) {
        const key = getStorageAccessCapabilityKey(target);
        const cap = key ? capabilities.get(key) : undefined;
        if (!cap || cap.canRead !== true || cap.canWrite !== true) throw new ForbiddenError(storageAccessDeniedCopy("no_access", locale));
      }
      for (const target of destTargets) {
        const key = getStorageAccessCapabilityKey(target);
        if (!key || capabilities.get(key)?.canWrite !== true) throw new ForbiddenError(storageAccessDeniedCopy("no_access", locale));
      }
    }

    await destinationAccess.verifyMove?.();
    // LOCAL/SFTP 节点：在磁盘/远端实际移动文件，成功后再更新 DB，避免 DB/磁盘路径不一致
    try {
      await moveBackingObject({
        storageNode: entry.storageNode,
        oldRelativePath: normalizedCurrentPath.path,
        newRelativePath,
      });
    } catch (error) {
      // A remote rename may have committed before its acknowledgement was lost.
      // Do not replay it against a path which might now contain another object.
      if (storageDriverCapabilities[entry.storageNode.driver].transport !== "filesystem") {
        throw new FileOperationUncertainError(apiCopy("apiCopy.files.op.moveUnconfirmed", {
          v0: normalizedCurrentPath.path, v1: newRelativePath,
          v2: getErrorMessage(error, tr("filesPage.move.errorUnknown")),
        }));
      }
      return {
        error: tr("filesPage.move.errorBackingMoveFailed", { driver: tr("filesPage.move.driverLocal"), message: getErrorMessage(error, tr("filesPage.move.errorUnknown")) }),
      } satisfies MoveFileActionState;
    }

    try {
      await prisma.$transaction(async (tx) => {
        // Update the root first so the unique constraint reserves the target
        // path before any descendant rows are changed. A file whose extension
        // changed gets its type from the new name: previews and icons
        // judge by mime, and the old one said "octet-stream" for `data.zip`.
        const newName = newRelativePath.split("/").pop() ?? newRelativePath;
        const oldName = entry.relativePath.split("/").pop() ?? entry.relativePath;
        const extensionChanged = entry.entryType === "FILE" && fileExtension(oldName) !== fileExtension(newName);
        await tx.fileEntry.update({
          where: { id: fileEntryId },
          data: { relativePath: newRelativePath, name: newName, ...(extensionChanged ? { mimeType: guessContentType(newName) } : {}) },
        });

        if (entry.entryType === "DIRECTORY") {
          const oldPrefix = entry.relativePath + "/";
          const newPrefix = newRelativePath + "/";
          // Their bytes move with the parent, including recycle-bin entries.
          // One UPDATE for the whole subtree, as the WebDAV MOVE does: a row per
          // descendant inside the interactive transaction hit Prisma's 5 s
          // transaction timeout from a few thousand entries. The prefix
          // length is counted by PostgreSQL (code points, not UTF-16 units).
          // A plain concatenation: the new prefix is taken as it is (it holds no "\": storage paths refuse it).
          await tx.$executeRaw`
            UPDATE file_entries
            SET "relativePath" = ${newPrefix} || substring("relativePath" from length(${oldPrefix}::text) + 1),
                "updatedAt" = (now() AT TIME ZONE 'UTC')
            WHERE "storageNodeId" = ${entry.storageNodeId}
              AND ${caseInsensitive
                ? Prisma.sql`lower("relativePath") LIKE ${`${escapeLikeLiteral(oldPrefix.toLowerCase())}%`} ESCAPE '\\'`
                : Prisma.sql`"relativePath" LIKE ${`${escapeLikeLiteral(oldPrefix)}%`} ESCAPE '\\'`}
          `;
        }
        await moveSharePaths(tx, {
          storageNodeId: entry.storageNodeId,
          oldPath: entry.relativePath,
          newPath: newRelativePath,
          isDirectory: entry.entryType === "DIRECTORY",
          caseInsensitive,
        });
      }, { timeout: 60_000 });
    } catch (databaseError) {
      // The backing move already succeeded. Compensate it if the atomic DB
      // update fails so storage and metadata do not remain permanently split.
      try {
        if (await statBackingObject({ storageNode: entry.storageNode, relativePath: normalizedCurrentPath.path })) throw new Error(apiCopy("apiCopy.files.op.exists", { v0: normalizedCurrentPath.path }));
        await moveBackingObject({
          storageNode: entry.storageNode,
          oldRelativePath: newRelativePath,
          newRelativePath: normalizedCurrentPath.path,
        });
      } catch (compensationError) {
        throw new FileOperationUncertainError(apiCopy("apiCopy.files.op.moveUnconfirmed", {
          v0: normalizedCurrentPath.path, v1: newRelativePath,
          // A database error has no message for people (its own is the query): it is named instead.
          v2: `${getErrorMessage(databaseError, tr("storagePage.action.indexWriteFailed"))}; ${getErrorMessage(compensationError, String(compensationError))}`,
        }));
      }
      throw databaseError;
    }

    await auditUserAction(session.userId, "storage.file_move", {
      entryId: entry.id, storageNodeId: entry.storageNodeId, oldPath: entry.relativePath, newPath: newRelativePath,
    }, undefined, entry.storageNode.teamId);
    return {
      success: tr("filesPage.move.success", { path: `/${newRelativePath}` }),
    } satisfies MoveFileActionState;
  } catch (error) {
    if (error instanceof FileOperationUncertainError) throw error;
    if (error instanceof AdvisoryLockBusyError) {
      return { error: apiCopy("apiCopy.files.op.busy"), busy: true } satisfies MoveFileActionState;
    }
    return {
      error: getErrorMessage(error, tr("filesPage.move.errorMoveFailed")),
    } satisfies MoveFileActionState;
  } finally {
    await releaseStorageQuotaGuard(destinationAccess);
    await release?.();
  }
}
