"use client";

import { redirectForSession } from "@/app/account/password/redirect-for-session";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { useSessionGate } from "@/lib/auth/session-context";
import { api } from "@/lib/http/api-client";
import { thrownActionMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";

/** One round of emptying the recycle bin. */
export type EmptyRecycleBinState = {
  /** Entries (a folder counts once) permanently deleted in this round. */
  deleted: number;
  /** Entries this round could not delete; the first few are named in `failures`. */
  failed: number;
  failures: string[];
  /** Where the next round continues, or null when the bin has been gone through. */
  cursor: string | null;
};

type EntryState = { success?: string; error?: string };

export function mutateRecycledEntry(action: "restore" | "delete", form: FormData, expectedTeamId?: string | null) {
  const { fileEntryId, ...version } = Object.fromEntries(form);
  const url = `/api/files/recycle-bin/${encodeURIComponent(String(fileEntryId))}`;
  return action === "restore"
    ? api.post<EntryState>(url, version, { expectedTeamId })
    : api.delete<EntryState>(url, { expectedTeamId, body: JSON.stringify(version) });
}

export function useRecycleForm(action: "restore" | "delete", onRefresh?: () => void) {
  const { t } = useI18n();
  const router = useRouter();
  const { currentTeamId } = useSessionGate();
  const [state, setState] = useState<EntryState>({});
  const [pending, setPending] = useState(false);

  async function submit(form: FormData) {
    setPending(true);
    try {
      const result = await mutateRecycledEntry(action, form, currentTeamId);
      setState(result);
      if (onRefresh) onRefresh();
      else router.refresh();
    } catch (error) {
      if (redirectForSession(error, router)) return;
      const fallback = t(action === "restore" ? "storagePage.action.fileRestoreFailed" : "storagePage.action.filePermanentlyDeleteFailed");
      setState({ error: thrownActionMessage(error, t, fallback) });
    } finally {
      setPending(false);
    }
  }

  return { state, submit, pending };
}
