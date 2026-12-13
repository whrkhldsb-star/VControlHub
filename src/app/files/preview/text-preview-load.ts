import { api, apiRequest } from "@/lib/http/api-client";
import { ApiError } from "@/lib/http/api-client-error";
import { readRefusal } from "@/lib/http/error-message";
import { readTextPrefix, TEXT_PREVIEW_MAX_BYTES } from "@/lib/http/read-text-prefix";
import type { EditableDraft } from "./text-preview-types";

export type LoadedText = {
  content: string;
  truncated: boolean;
  draftVersion: { updatedAt?: string | null; contentVersion?: string; lastModifiedMs?: number | null };
  /** The edit API refused the file (too large, or not editable text): it is shown read-only instead. */
  refused: boolean;
};

/**
 * Reads a file for the text preview: through the edit API (or SFTP read) when it is to be edited, with the version
 * the save will compare against; otherwise its first MiB.
 */
export async function loadTextPreview({ href, fileEntryId, editRequested, sshBound, nodeId, relativePath, signal, t }: {
  href: string;
  fileEntryId?: string;
  editRequested: boolean;
  sshBound: boolean;
  nodeId?: string;
  relativePath?: string;
  signal: AbortSignal;
  t: (key: string, vars?: Record<string, string | number>) => string;
}): Promise<LoadedText> {
  const readPrefix = async () => {
    const res = await apiRequest<Response>(href, { raw: true, signal });
    if (!res.ok) {
      // The server says why it refused (no grant on this folder, file gone); the status alone does not.
      throw new Error(
        (await readRefusal(res)) || t("textPreview.error.loadFailedStatus", { status: res.status }),
      );
    }
    return readTextPrefix(res, TEXT_PREVIEW_MAX_BYTES);
  };
  type Loaded = Omit<LoadedText, "refused">;
  const readEditable = async (): Promise<Loaded> => {
    if (sshBound && nodeId && relativePath) {
      const data = await api.post<{
        content?: string;
        encoding?: "text" | "base64";
        contentVersion?: string; lastModifiedMs?: number | null;
        draft?: EditableDraft;
      }>("/api/storage/sftp-ops", {
        action: "read",
        nodeId,
        path: relativePath,
      }, { signal });
      if (data.encoding === "base64") {
        throw new Error(t("textPreview.error.binaryEditable"));
      }
      const remoteContent = data.content ?? data.draft?.content;
      if (typeof remoteContent !== "string") {
        throw new Error(t("textPreview.error.loadFailed"));
      }
      // Optimistic-lock token for the save below. Without it a second
      // editor's save would silently overwrite this one's work.
      return { content: remoteContent, truncated: false, draftVersion: { contentVersion: data.contentVersion, lastModifiedMs: data.lastModifiedMs ?? null } };
    }
    const data = await api.get<{ draft: EditableDraft }>(`/api/files/editable/${fileEntryId}`, {
      signal,
    });
    return {
      content: data.draft.content,
      truncated: false,
      draftVersion: { updatedAt: data.draft.updatedAt, lastModifiedMs: data.draft.lastModifiedMs },
    };
  };
  let loaded: Loaded;
  let refused = false;
  if (editRequested && fileEntryId) {
    try {
      loaded = await readEditable();
    } catch (err) {
      // Every text file on a local or SFTP node is "editable", but the edit API only takes small ones (512 KiB,
      // 1 MiB over SFTP): a log or a SQL dump could not be opened at all, only downloaded. A refusal for size
      // or type falls back to the read-only preview, which shows the first MiB.
      if (!(err instanceof ApiError && (err.status === 400 || err.status === 413))) throw err;
      refused = true;
      const prefix = await readPrefix();
      loaded = { content: prefix.text, truncated: prefix.truncated, draftVersion: {} };
    }
  } else {
    const prefix = await readPrefix();
    loaded = { content: prefix.text, truncated: prefix.truncated, draftVersion: {} };
  }
  return { ...loaded, refused };
}
