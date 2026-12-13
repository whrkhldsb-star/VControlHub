import type { SessionPayload } from "@/lib/auth/session";
import { auditUserAction } from "@/lib/auth/audit-log";
import type { Locale } from "@/lib/i18n/core";
import { serviceT } from "@/lib/i18n/service-locale";
import { copyFileEntry } from "./copy-operation";
import { executeDeleteFile } from "./delete-operation";
import { executeMoveFile, type MoveConflictPolicy, type MoveFileActionState } from "./move-operation";
import { FileOperationBusyError } from "./operation-schema";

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
  lockWaitMs?: number;
  onProgress?: (done: number, total: number) => Promise<void>;
}): Promise<MoveFileActionState> {
  const form = new FormData();
  form.set("fileEntryId", input.fileEntryId);
  form.set("targetDir", input.targetDir);
  if (input.policy) form.set("conflictPolicy", input.policy);
  const moved = await executeMoveFile(input.session, form, input.locale, { lockWaitMs: input.lockWaitMs });
  if (!moved.conflict || input.policy !== "overwrite") return moved;

  const tr = await serviceT(input.locale);
  let copied: Awaited<ReturnType<typeof copyFileEntry>>;
  try {
    copied = await copyFileEntry({
      session: input.session,
      fileEntryId: input.fileEntryId,
      targetDir: input.targetDir,
      policy: "overwrite",
      signal: input.signal,
      lockWaitMs: input.lockWaitMs,
      onProgress: input.onProgress,
    });
  } catch (error) {
    if (error instanceof FileOperationBusyError) return { error: error.message, busy: true };
    throw error;
  }
  const remove = new FormData();
  remove.set("fileEntryId", input.fileEntryId);
  const removed = await executeDeleteFile(input.session, remove, input.locale, { lockWaitMs: input.lockWaitMs });
  if (removed.error) {
    // The destination holds the new content; only the original is still where it was.
    return { error: tr("filesPage.move.replacedSourceKept", { path: `/${copied.path}`, message: removed.error }), needsReconcile: true };
  }
  await auditUserAction(input.session.userId, "storage.file_move", {
    entryId: input.fileEntryId, storageNodeId: moved.source.storageNodeId,
    oldPath: moved.source.oldPath, newPath: copied.path, overwrite: true,
  }, undefined, moved.source.teamId);
  return { success: tr("filesPage.move.replaced", { path: `/${copied.path}` }) };
}
