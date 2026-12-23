import {
  assertStorageAccess,
  createAgentFileClient,
  findAffectedShareIds,
  getStorageAccessCapabilities,
  getStorageAccessCapabilityKey,
  isCaseInsensitiveStorageNode,
  localPathVersion,
  localRootIdentity,
  lockStorageFileOverwrite,
  lockStorageOperation,
  storageAccessDeniedCopy,
} from "@/lib/storage";
import { storageDriverCapabilities } from "@/lib/storage/client";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { auditUserAction } from "@/lib/auth/audit-log";
import crypto from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { SessionPayload } from "@/lib/auth/session";
import { teamWhere } from "@/lib/auth/team-scope";
import { ForbiddenError, BusinessError } from "@/lib/errors";
import { prisma } from "@/lib/db";
import { serviceT } from "@/lib/i18n/service-locale";
import type { Locale, TFn } from "@/lib/i18n/core";
import { getErrorMessage } from "@/lib/http/error-message";
import { apiCopy } from "@/lib/i18n/api-copy";
import { lockJobAttempt } from "@/lib/job/checkpoint";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import type { JobContext } from "@/lib/job/runner";
import type { captureMoveSource } from "./copy-source";
import type { LockedMove } from "./move-target";

/** What deleting one file entry did: the storage page's delete action returns it as its state. */
export type DeleteFileResult = {
  error?: string;
  success?: string;
  /** Soft-delete: whether the physical object was removed. */
  physicalDeleted?: boolean;
  /** Soft-delete: index updated but physical object still present / failed. */
  needsReconcile?: boolean;
  /** Nothing was changed: another operation holds this path. Worth trying again. */
  busy?: boolean;
};

async function authorizeDeleteDescendants(
  session: SessionPayload, storageNodeId: string, descendants: { relativePath: string }[], t: TFn,
) {
  if (!descendants.length) return;
  if (descendants.length > 10000) throw new BusinessError(t("backend.storageHardening.files.tooManyChildren"));
  const targets = descendants.map(({ relativePath }) => ({ storageNodeId, relativePath }));
  const capabilities = await getStorageAccessCapabilities({ session, targets });
  for (const target of targets) {
    const key = getStorageAccessCapabilityKey(target);
    if (!key || capabilities.get(key)?.canDelete !== true) {
      throw new ForbiddenError(t("backend.storageHardening.files.childDeleteDenied"));
    }
  }
}

type DeleteFileOptions = {
  lockWaitMs?: number;
  attempt?: Pick<JobContext, "claim" | "signal">;
  /** The entry's copy is complete: recycle exactly what was copied, under the locks the copy holds. */
  replacement?: Pick<LockedMove, "lock" | "signal"> & {
    target: { entry: Pick<LockedMove["target"]["entry"], "id" | "storageNodeId" | "relativePath" | "entryType"> };
    verifySource: Awaited<ReturnType<typeof captureMoveSource>>;
  };
  /** Runs under the path locks once the entry is read again, before anything changes: a WebDAV If-Match. */
  beforeDelete?: () => Promise<void>;
};

export async function executeDeleteFile(
  session: SessionPayload, formData: FormData, locale?: Locale, options: DeleteFileOptions = {},
): Promise<DeleteFileResult> {
  const t = await serviceT(locale);
  let release: (() => Promise<void>) | null = null;
  let unlockPath: (() => Promise<void>) | undefined;
  try {
    const fileEntryId = String(formData.get("fileEntryId") ?? "").trim();

    if (!fileEntryId) {
      return { error: t("storagePage.action.missingFileEntryParam") } satisfies DeleteFileResult;
    }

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
        relativePath: true,
        storageNodeId: true,
        storageNode: {
          select: {
            driver: true,
            agentFileShare: { select: { rootIdentity: true } },
            basePath: true,
            // Path case rules only: the delete never connects with the server's credentials.
            server: { select: { operatingSystem: true } },
          },
        },
      },
    });

    if (!entry) {
      return { error: t("storagePage.action.fileEntryNotFound") } satisfies DeleteFileResult;
    }
    const { replacement, attempt } = options;
    const signal = replacement?.signal ?? attempt?.signal;
    signal?.throwIfAborted();
    if (replacement) {
      replacement.lock.assertHeld();
      const source = replacement.target.entry;
      if (replacement.lock.nodeId !== entry.storageNodeId || entry.id !== source.id || entry.storageNodeId !== source.storageNodeId ||
          entry.relativePath !== source.relativePath || entry.entryType !== source.entryType) {
        throw new Error(apiCopy("apiCopy.files.op.changed"));
      }
    } else {
      release = await lockStorageOperation(entry.storageNodeId, entry.relativePath, { waitMs: options.lockWaitMs });
      if (!release) return { error: apiCopy("apiCopy.files.op.busy"), busy: true } satisfies DeleteFileResult;
      signal?.throwIfAborted();
      unlockPath = await lockStorageFileOverwrite(entry.storageNodeId, entry.relativePath);
    }
    const current = await prisma.fileEntry.findFirst({
      where: { id: fileEntryId, isDeleted: false, storageNode: teamWhere(session) },
      select: { relativePath: true, storageNodeId: true, entryType: true, updatedAt: true },
    });
    if (!current || current.relativePath !== entry.relativePath ||
        current.storageNodeId !== entry.storageNodeId || current.entryType !== entry.entryType) {
      throw new Error(apiCopy("apiCopy.files.op.changed"));
    }

    const deleteAccess = await assertStorageAccess({
      session,
      storageNodeId: entry.storageNodeId,
      relativePath: entry.relativePath,
      operation: "delete",
    });
    if (!deleteAccess.allowed) {
      return { error: storageAccessDeniedCopy(deleteAccess.reason, locale) } satisfies DeleteFileResult;
    }
    await options.beforeDelete?.();

    const caseInsensitive = isCaseInsensitiveStorageNode(entry.storageNode);
    const descendants = entry.entryType === "DIRECTORY"
      ? await prisma.fileEntry.findMany({
          where: { storageNodeId: entry.storageNodeId, relativePath: { startsWith: escapeLikeLiteral(`${entry.relativePath}/`), ...(caseInsensitive ? { mode: "insensitive" as const } : {}) }, isDeleted: false },
          select: { id: true, entryType: true, updatedAt: true, relativePath: true },
          take: 10001,
        })
      : [];
    await authorizeDeleteDescendants(session, entry.storageNodeId, descendants, t);

    const affectedShareIds = await findAffectedShareIds({
      storageNodeId: entry.storageNodeId,
      relativePath: entry.relativePath,
      isDirectory: entry.entryType === "DIRECTORY",
      caseInsensitive,
    });
    const { rootIdentity } = storageDriverCapabilities[entry.storageNode.driver];
    const local = rootIdentity === "device-inode";
    const deletedAgentRoot = local ? await localRootIdentity(entry.storageNode.basePath) : entry.storageNode.agentFileShare?.rootIdentity ?? null;
    const versions = new Map<string, string>();
    if (local) {
      for (const member of [entry, ...descendants]) {
        signal?.throwIfAborted();
        versions.set(member.id, await localPathVersion(entry.storageNode.basePath, member.relativePath) ?? "absent");
      }
    } else if (rootIdentity === "paired-root") {
      if (!deletedAgentRoot?.startsWith("v2:")) throw new Error(apiCopy("apiCopy.files.op.changed"));
      const agent = createAgentFileClient(entry.storageNodeId, undefined, deletedAgentRoot);
      for (const member of [entry, ...descendants]) {
        signal?.throwIfAborted();
        const physical = await agent.stat(member.relativePath);
        if (!physical?.etag || physical.isDirectory !== (member.entryType === "DIRECTORY")) {
          throw new Error(apiCopy("apiCopy.files.op.changed"));
        }
        versions.set(member.id, physical.etag);
      }
    }

    if (replacement) {
      await replacement.verifySource([{ id: entry.id, ...current }, ...descendants], versions);
      replacement.signal.throwIfAborted();
      replacement.lock.assertHeld();
    }
    const deleted = { isDeleted: true, deleteBatchId: crypto.randomUUID(), deletedAgentRoot };
    const storageNodeId = entry.storageNodeId;
    const deleteWrites = (db: Pick<Prisma.TransactionClient, "fileEntry" | "shareLink">) => {
      const children: Prisma.PrismaPromise<unknown>[] = [];
      if (versions.size || replacement) {
        for (const child of descendants) {
          children.push(db.fileEntry.update({
            where: { id: child.id, storageNodeId, relativePath: child.relativePath, isDeleted: false, updatedAt: child.updatedAt },
            data: { ...deleted, storageVersion: versions.get(child.id) },
          }));
        }
      } else if (descendants.length) {
        children.push(db.fileEntry.updateMany({
          where: { id: { in: descendants.map(child => child.id) }, storageNodeId, isDeleted: false },
          data: deleted,
        }));
      }
      return [
        ...children,
        db.fileEntry.update({
          where: { id: fileEntryId, storageNodeId, relativePath: entry.relativePath, isDeleted: false, updatedAt: current.updatedAt },
          data: { ...deleted, storageVersion: versions.get(fileEntryId) },
        }),
        db.shareLink.updateMany({
          where: { id: { in: affectedShareIds }, revokedAt: null },
          data: { revokedAt: new Date() },
        }),
      ];
    };
    if (signal) {
      await prisma.$transaction(async tx => {
        // A reclaim can precede the next heartbeat. Serialize the actual
        // recycle write with that transition, including after a long copy.
        signal.throwIfAborted();
        if (attempt) await lockJobAttempt(tx, attempt.claim);
        signal.throwIfAborted();
        for (const write of deleteWrites(tx)) await write;
        signal.throwIfAborted();
        replacement?.lock.assertHeld();
      }, { timeout: 60_000 });
    } else {
      await prisma.$transaction(deleteWrites(prisma));
    }

    await auditUserAction(
      session.userId,
      "storage.file_delete",
      {
        entryId: entry.id,
        entryName: entry.name,
        relativePath: entry.relativePath,
        physicalDeleted: false,
        recycleBin: true,
      },
      "INFO",
      session.currentTeamId,
    );

    return {
      success: t("storagePage.action.fileMovedToRecycle", { name: entry.name }),
      physicalDeleted: false,
      needsReconcile: false,
    } satisfies DeleteFileResult;
  } catch (error) {
    if (error instanceof LeaseLostError) throw error;
    return {
      error: getErrorMessage(error, t("storagePage.action.fileDeleteFailed")),
    } satisfies DeleteFileResult;
  } finally {
    try { await unlockPath?.(); } finally { await release?.(); }
  }
}
