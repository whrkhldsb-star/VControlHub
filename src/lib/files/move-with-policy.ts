import type { SessionPayload } from "@/lib/auth/session";
import type { Claim } from "@/lib/job/claim-context";
import { auditUserAction } from "@/lib/auth/audit-log";
import type { Locale } from "@/lib/i18n/core";
import { serviceT } from "@/lib/i18n/service-locale";
import { copyFileEntry } from "./copy-operation";
import { executeDeleteFile } from "./delete-operation";
import { executeMoveFile, type MoveConflictPolicy, type MoveFileActionState } from "./move-operation";
import { apiCopy } from "@/lib/i18n/api-copy";
import { AppError } from "@/lib/errors";
import { FileOperationUncertainError } from "@/lib/storage";

/**
 * Move one entry, doing what `policy` says when the destination already has an
 * item of that name. Without a policy such a move is refused, as it
 * always was.
 *
 * "Replace" is put together from the two operations that already know how to
 * do each half safely on every kind of node: the entry is copied over the
 * existing one (which keeps the replaced file as a version and merges folders),
 * then the original goes to the recycle bin. A plain rename onto an occupied
 * path would destroy what is there with no way back.
 */
export async function moveFileWithPolicy(input: {
  session: SessionPayload;
  fileEntryId: string;
  targetDir: string;
  policy?: MoveConflictPolicy | null;
  locale?: Locale;
  signal?: AbortSignal;
  claim?: Claim;
  lockWaitMs?: number;
  onProgress?: (done: number, total: number) => Promise<void>;
}): Promise<MoveFileActionState> {
  return executeMoveFile(input.session, { fileEntryId: input.fileEntryId, targetDir: input.targetDir, conflictPolicy: input.policy }, input.locale, {
    lockWaitMs: input.lockWaitMs,
    signal: input.signal,
    claim: input.claim,
    async replace(move) {
      const tr = await serviceT(input.locale);
      const copied = await copyFileEntry({
        session: input.session,
        claim: move.claim,
        fileEntryId: input.fileEntryId,
        targetDir: input.targetDir,
        policy: "overwrite",
        signal: move.signal,
        onProgress: input.onProgress,
      }, move);
      if (!copied.verifySource) throw new FileOperationUncertainError(apiCopy("apiCopy.files.op.changed"));
      const removed = await executeDeleteFile(input.session, { fileEntryId: input.fileEntryId }, input.locale, {
        attempt: input.claim && { claim: input.claim, signal: move.signal },
        replacement: { ...move, verifySource: copied.verifySource },
      }).catch((error: unknown) => {
        // A refusal recycled nothing: the source is kept. Anything else may have recycled it.
        if (error instanceof AppError) return { error: error.message };
        throw new FileOperationUncertainError(apiCopy("apiCopy.files.op.moveUnconfirmed", {
          v0: move.target.sourcePath, v1: copied.path, v2: tr("storagePage.action.fileDeleteFailed"),
        }));
      });
      if (removed.error) {
        return {
          error: tr("filesPage.move.replacedSourceKept", { path: `/${copied.path}`, message: removed.error }),
          needsReconcile: true,
        };
      }
      const { entry } = move.target;
      await auditUserAction(input.session.userId, "storage.file_move", {
        entryId: input.fileEntryId, storageNodeId: entry.storageNodeId,
        oldPath: entry.relativePath, newPath: copied.path, overwrite: true,
      }, undefined, entry.storageNode.teamId);
      return { success: tr("filesPage.move.replaced", { path: `/${copied.path}` }) };
    },
  });
}
