"use client";

/**
 * SshFileManager — remote file browser with drag-and-drop upload.
 *
 * Rendered as a side panel inside SshTerminalPanel when the user
 * toggles the "Files" button. Browses the remote server via SFTP
 * API routes, supports navigation, upload, download, delete, mkdir.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { AlertTriangle } from "@/components/icons";

import { ConfirmDialog } from "./confirm-dialog";
import { SshFileList, SshUploadProgressList } from "./ssh-file-manager-list";
import { DirEntry, getCsrfToken, SshFileManagerHeader, UploadProgress } from "./ssh-file-manager-parts";
import { getErrorMessage } from "@/lib/http/error-message";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { randomId } from "@/lib/ui/random-id";

export type SshFileManagerProps = {
  serverId: string;
};

function useSshDirectory(serverId: string) {
  const { t } = useI18n();
  const [currentPath, setCurrentPath] = useState("");
  const [entries, setEntries] = useState<DirEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [selectedEntry, setSelectedEntry] = useState<string | null>(null);
  const [showMkdir, setShowMkdir] = useState(false);
  const [mkdirName, setMkdirName] = useState("");
  const [renameTarget, setRenameTarget] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [pendingDeleteEntry, setPendingDeleteEntry] = useState<DirEntry | null>(null);
  const listAbortRef = useRef<AbortController | null>(null);
  const requestedPathRef = useRef("");
  const displayedPathRef = useRef("");
  useEffect(() => () => {
    requestedPathRef.current = "";
    listAbortRef.current?.abort();
  }, []);

  const loadDir = useCallback(
    async (path?: string, options?: { throwOnError?: boolean }) => {
      if (listAbortRef.current) listAbortRef.current.abort();
      if (requestedPathRef.current !== path) {
        setSelectedEntry(null);
        setRenameTarget(null);
        setRenameValue("");
        setShowMkdir(false);
        setMkdirName("");
        setPendingDeleteEntry(null);
      }
      requestedPathRef.current = path ?? "";
      const ac = new AbortController();
      listAbortRef.current = ac;

      setLoading(true);
      setError("");
      try {
        const data = await api.post<{ path: string; entries?: DirEntry[] }>(`/api/servers/${serverId}/sftp/list`, { path }, { signal: ac.signal });

        if (ac.signal.aborted) return;
        requestedPathRef.current = data.path;
        displayedPathRef.current = data.path;
        setCurrentPath(data.path);
        setEntries(data.entries || []);
      } catch (err) {
        if (ac.signal.aborted) return;
        requestedPathRef.current = displayedPathRef.current;
        if (options?.throwOnError) throw err;
        setError(
          err instanceof Error
            ? err.message
            : t("sshFileManager.listFailed"),
        );
      } finally {
        if (!ac.signal.aborted) setLoading(false);
      }
    },
    [serverId, t],
  );

  useEffect(() => {
    if (currentPath) return;
    const init = async () => {
      try {
        // Let the server select the configured account's initial directory.
        await loadDir(undefined, { throwOnError: true });
      } catch {
        // An unrestricted account can still browse / if its home is unavailable.
        await loadDir("/");
      }
    };
    void init();
  }, [currentPath, loadDir]);

  const breadcrumbs = currentPath ? currentPath.split("/").filter(Boolean) : [];

  function navigateToBreadcrumb(index: number) {
    if (index < 0) {
      loadDir("/");
      return;
    }
    loadDir("/" + breadcrumbs.slice(0, index + 1).join("/"));
  }

  function navigateInto(dirName: string) {
    loadDir(currentPath.replace(/\/$/, "") + "/" + dirName);
  }

  function navigateUp() {
    const parts = currentPath.replace(/\/+$/, "").split("/").filter(Boolean);
    if (parts.length === 0) {
      loadDir("/");
      return;
    }
    loadDir("/" + parts.slice(0, -1).join("/"));
  }

  const canGoUp = currentPath.replace(/\/+$/, "") !== "" && currentPath !== "/";

  return {
    t, currentPath, entries, loading, error, setError, selectedEntry, setSelectedEntry, showMkdir,
    setShowMkdir, mkdirName, setMkdirName, renameTarget, setRenameTarget, renameValue,
    setRenameValue, pendingDeleteEntry, setPendingDeleteEntry, requestedPathRef, loadDir,
    breadcrumbs, navigateToBreadcrumb, navigateInto, navigateUp, canGoUp,
  };
}

export function SshFileManager({ serverId }: SshFileManagerProps) {
  const {
    t, currentPath, entries, loading, error, setError, selectedEntry, setSelectedEntry, showMkdir,
    setShowMkdir, mkdirName, setMkdirName, renameTarget, setRenameTarget, renameValue,
    setRenameValue, pendingDeleteEntry, setPendingDeleteEntry, requestedPathRef, loadDir,
    breadcrumbs, navigateToBreadcrumb, navigateInto, navigateUp, canGoUp,
  } = useSshDirectory(serverId);
  const [uploads, setUploads] = useState<Array<UploadProgress & { id: string }>>([]);
  const [dragOver, setDragOver] = useState(false);
  const { run, busyKey } = useAsyncAction();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleUpload = useCallback(
    async (files: FileList) => {
      if (loading || !currentPath) return;
      const dir = currentPath;
      const batch = Array.from(files);
      const newUploads = batch.map((file) => ({ id: randomId(), fileName: file.name, percent: 0, status: "uploading" as const }));
      const batchIds = new Set(newUploads.map((item) => item.id));
      setUploads((prev) => [...prev, ...newUploads]);

      for (let i = 0; i < batch.length; i++) {
        const file = batch[i]!;
        const uploadId = newUploads[i]!.id;
        const formData = new FormData();
        formData.append("file", file);
        formData.append("path", dir);

        try {
          await uploadViaXhr(serverId, formData, (update) => {
            setUploads((prev) => prev.map((item) => item.id === uploadId ? { ...item, ...update } : item));
          }, {
            uploadFailed: (status, reason) => (reason ? t("sshFileManager.uploadFailedReason", { status, reason }) : t("sshFileManager.uploadFailed", { status })),
            networkError: t("sshFileManager.networkError"),
          });
        } catch (error) {
          // The upload row already shows a refused or failed request. A failure
          // before the request was sent left the row "uploading" for ever.
          setUploads((prev) => prev.map((item) => item.id === uploadId && item.status === "uploading"
            ? { ...item, status: "error", error: getErrorMessage(error, t("sshFileManager.networkError")) }
            : item));
        }
      }

      // Finishing an upload must not navigate back after the user changed folders.
      if (requestedPathRef.current === currentPath) void loadDir(currentPath);
      // Keep failed rows past the auto-clear window — success rows are
      // noise once the refresh lands, but an error the user glanced away
      // from must stay visible (this list is the only error surface).
      setTimeout(() => setUploads((prev) => prev.filter((u) => !batchIds.has(u.id) || u.status !== "done")), 3000);
    },
    [currentPath, loading, serverId, requestedPathRef, loadDir, t],
  );

  function handleDownload(entry: DirEntry) {
    if (!entry.isFile) return;
    const filePath = currentPath.replace(/\/$/, "") + "/" + entry.name;
    // GET download is session-cookie authenticated (SAFE_METHODS skip CSRF).
    // Do not put csrf_token in the query string (history / access logs / Referer).
    window.open(
      `/api/servers/${serverId}/sftp/download?path=${encodeURIComponent(filePath)}`,
      "_blank",
    );
  }

  /** The dialog waits for it, and says why it failed. */
  async function handleDelete(entry: DirEntry) {
    const filePath = currentPath.replace(/\/$/, "") + "/" + entry.name;
    await api.delete(`/api/servers/${serverId}/sftp/delete?path=${encodeURIComponent(filePath)}`);
    if (requestedPathRef.current !== currentPath) return;
    setPendingDeleteEntry(null);
    loadDir(currentPath);
  }

  /** Writes to the folder on screen, once at a time; a second press while the server has not answered does nothing. */
  function change(key: "mkdir" | "rename", fallback: string, request: () => Promise<unknown>, close: () => void) {
    void run(key, async () => {
      await request();
      if (requestedPathRef.current !== currentPath) return;
      close();
      loadDir(currentPath);
    }, { fallback, onError: (message) => { if (requestedPathRef.current === currentPath) setError(message); } });
  }

  function handleMkdir() {
    const name = mkdirName.trim();
    if (!name) return;
    const newPath = currentPath.replace(/\/$/, "") + "/" + name;
    change("mkdir", t("sshFileManager.mkdirFailed"), () => api.post(`/api/servers/${serverId}/sftp/mkdir`, { path: newPath }), () => {
      setShowMkdir(false);
      setMkdirName("");
    });
  }

  function handleRename() {
    if (!renameTarget || !renameValue.trim()) return;
    const oldPath = currentPath.replace(/\/$/, "") + "/" + renameTarget;
    const newPath = currentPath.replace(/\/$/, "") + "/" + renameValue.trim();
    change("rename", t("sshFileManager.renameFailed"), () => api.post(`/api/servers/${serverId}/sftp/rename`, { oldPath, newPath }), () => {
      setRenameTarget(null);
      setRenameValue("");
    });
  }

  function onDragOver(e: React.DragEvent) {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(true);
  }

  function onDragLeave(e: React.DragEvent) {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
  }

  function onDrop(e: React.DragEvent) {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
    if (e.dataTransfer.files.length > 0) handleUpload(e.dataTransfer.files);
  }

  return (
    <div className="flex max-h-[50vh] w-full shrink-0 flex-col gap-2 overflow-y-auto lg:ml-3 lg:max-h-none lg:w-72" data-testid={`ssh-file-manager-${serverId}`}>
      <SshFileManagerHeader breadcrumbs={breadcrumbs} disabled={loading || !currentPath} creating={busyKey === "mkdir"} fileInputRef={fileInputRef} mkdirName={mkdirName} onMkdir={handleMkdir} onNavigateToBreadcrumb={navigateToBreadcrumb} onGoUp={canGoUp ? navigateUp : undefined} onSelectFiles={handleUpload} setMkdirName={setMkdirName} setShowMkdir={setShowMkdir} showMkdir={showMkdir} t={t} />
      {error && <div className="flex items-center gap-2 rounded-xl border border-[var(--danger-border)] px-3 py-2 text-xs text-[var(--danger)]"><AlertTriangle size={14} className="shrink-0" aria-hidden="true" /><span>{error}</span></div>}
      <SshUploadProgressList uploads={uploads} />
      <SshFileList dragOver={dragOver} entries={entries} error={error} loading={loading} onDelete={setPendingDeleteEntry} onDownload={handleDownload} onDragLeave={onDragLeave} onDragOver={onDragOver} onDrop={onDrop} onNavigateInto={navigateInto} onGoUp={canGoUp ? navigateUp : undefined} onRename={handleRename} renaming={busyKey === "rename"} renameTarget={renameTarget} renameValue={renameValue} selectedEntry={selectedEntry} setRenameTarget={setRenameTarget} setRenameValue={setRenameValue} setSelectedEntry={setSelectedEntry} t={t} />
      <ConfirmDialog
        open={pendingDeleteEntry !== null}
        title={t(pendingDeleteEntry?.isDirectory ? "sshFileManager.deleteFolderTitle" : "sshFileManager.deleteFileTitle")}
        description={pendingDeleteEntry ? t("sshFileManager.confirmDelete", { name: pendingDeleteEntry.name }) : ""}
        cancelLabel={t("common.cancel")} confirmLabel={t("common.confirmDelete")} errorFallback={t("sshFileManager.deleteFailed")} closeOnBackdrop={false}
        onCancel={() => setPendingDeleteEntry(null)}
        onConfirm={() => pendingDeleteEntry ? handleDelete(pendingDeleteEntry) : undefined}
      />
    </div>
  );
}

/** The reason in the server's JSON error, when it gives one beyond the generic "Upload failed". */
function uploadFailureReason(xhr: XMLHttpRequest): string | null {
  try {
    const body = JSON.parse(xhr.responseText) as { message?: unknown; error?: unknown };
    const reason = typeof body.message === "string" ? body.message : typeof body.error === "string" ? body.error : "";
    const trimmed = reason.trim().slice(0, 200);
    return trimmed && trimmed !== "Upload failed" ? trimmed : null;
  } catch {
    return null;
  }
}

function uploadViaXhr(
  serverId: string,
  formData: FormData,
  onUpdate: (update: Partial<UploadProgress>) => void,
  errorMsgs: { uploadFailed: (status: number, reason?: string | null) => string; networkError: string },
) {
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/servers/${serverId}/sftp/upload`);
    xhr.setRequestHeader("X-CSRF-Token", getCsrfToken());

    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      const percent = Math.round((e.loaded / e.total) * 100);
      onUpdate({ percent });
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onUpdate({ status: "done", percent: 100 });
        resolve();
        return;
      }
      // The status alone ("Upload failed (403)") does not say whether the
      // folder is read-only, gone, or the file too large; the server does.
      const msg = errorMsgs.uploadFailed(xhr.status, uploadFailureReason(xhr));
      onUpdate({ status: "error", error: msg });
      reject(new Error(msg));
    };

    xhr.onerror = () => {
      const msg = errorMsgs.networkError;
      onUpdate({ status: "error", error: msg });
      reject(new Error(msg));
    };

    xhr.send(formData);
  });
}
