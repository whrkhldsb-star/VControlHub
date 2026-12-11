"use server";

import { requirePermission } from "@/lib/auth/authorization";
import { storagePermissionDenied } from "../storage/actions-helpers";
import { executeMoveFile, type MoveFileActionState } from "@/lib/files/move-operation";
import { moveFileWithPolicy } from "@/lib/files/move-with-policy";
import { FileOperationUncertainError } from "@/lib/files/operation-schema";
import { withServerActionLocale } from "@/lib/i18n/server-locale";
export type { MoveFileActionState } from "@/lib/files/move-operation";

export async function moveFileAction(_prev: MoveFileActionState | null, formData: FormData): Promise<MoveFileActionState> {
  return withServerActionLocale(() => moveFileActionImpl(_prev, formData));
}

async function moveFileActionImpl(_prev: MoveFileActionState | null, formData: FormData): Promise<MoveFileActionState> {
  try {
    const session = await requirePermission("storage:write").catch(storagePermissionDenied);
    if ("error" in session) return session;
    const policy = String(formData.get("conflictPolicy") ?? "");
    // Without a conflict policy the move is refused when the name is taken, as before.
    if (policy !== "rename" && policy !== "skip" && policy !== "overwrite") return await executeMoveFile(session, formData);
    return await moveFileWithPolicy({
      session,
      fileEntryId: String(formData.get("fileEntryId") ?? "").trim(),
      targetDir: String(formData.get("targetDir") ?? "").trim(),
      policy,
    });
  } catch (error) {
    if (error instanceof FileOperationUncertainError)
      return { error: error.message, needsReconcile: true } satisfies MoveFileActionState;
    throw error;
  }
}
