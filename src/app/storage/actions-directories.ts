"use server";

import { requirePermission } from "@/lib/auth/authorization";
import { serverT, withServerActionLocale } from "@/lib/i18n/server-locale";
import { storagePermissionDenied, type StorageActionState } from "./actions-helpers";
import { createStorageFolder } from "@/lib/files/create-folder";
import { renameFileEntry } from "@/lib/files/rename-operation";

export async function createFolderAction(
  _prev: StorageActionState | null,
  formData: FormData,
): Promise<StorageActionState> {
  return withServerActionLocale(async () => {
    const session = await requirePermission("storage:write").catch(storagePermissionDenied);
    if ("error" in session) return session;
    return createStorageFolder(session, formData, await serverT());
  });
}

export async function renameFileEntryAction(
  _prev: StorageActionState | null,
  formData: FormData,
): Promise<StorageActionState> {
  return withServerActionLocale(async () => {
    const session = await requirePermission("storage:write").catch(storagePermissionDenied);
    if ("error" in session) return session;
    return renameFileEntry(session, formData, await serverT());
  });
}
