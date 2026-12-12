"use server";

import { requirePermission } from "@/lib/auth/authorization";
import { storagePermissionDenied } from "./actions-helpers";
import { serverT, withServerActionLocale } from "@/lib/i18n/server-locale";
import type { EmptyRecycleBinState, StorageActionState } from "./actions-helpers";
import { executeDeleteFile, type DeleteFileResult } from "@/lib/files/delete-operation";
import { restoreRecycledEntry, permanentlyDeleteEntry, emptyRecycleBin } from "@/lib/files/recycle-operations";

export async function deleteFileEntryAction(_prev: DeleteFileResult | null, formData: FormData): Promise<DeleteFileResult> {
  return withServerActionLocale(async () => {
    const session = await requirePermission("storage:delete").catch(storagePermissionDenied);
    if ("error" in session) return session;
    return executeDeleteFile(session, formData);
  });
}

export async function restoreFileEntryAction(
  _prev: StorageActionState | null,
  formData: FormData,
): Promise<StorageActionState> {
  return withServerActionLocale(async () => {
    const session = await requirePermission("storage:delete").catch(storagePermissionDenied);
    if ("error" in session) return session;
    return restoreRecycledEntry(session, formData, await serverT());
  });
}

export async function permanentDeleteFileEntryAction(
  _prev: StorageActionState | null,
  formData: FormData,
): Promise<StorageActionState> {
  return withServerActionLocale(async () => {
    const session = await requirePermission("storage:delete").catch(storagePermissionDenied);
    if ("error" in session) return session;
    return permanentlyDeleteEntry(session, formData, await serverT());
  });
}

export async function emptyRecycleBinAction(
  _prev: EmptyRecycleBinState | null,
  formData: FormData,
): Promise<EmptyRecycleBinState> {
  return withServerActionLocale(async () => {
    const session = await requirePermission("storage:delete").catch(storagePermissionDenied);
    if ("error" in session) return { ...session, deleted: 0, failed: 0, failures: [], cursor: null };
    return emptyRecycleBin(session, formData, await serverT());
  });
}
