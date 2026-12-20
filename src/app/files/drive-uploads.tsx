"use client";

import { useState, useCallback } from "react";

import { useI18n } from "@/lib/i18n/use-locale";
import { FileUploadDropzoneLazy } from "./file-upload-dropzone-lazy";
import { type FilesApiResponse } from "./files-browser-helpers";
import { ActionButton } from "@/components/action-button";
import { CheckboxField } from "@/components/ui-primitives";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { Dialog } from "@/components/ui/dialog";
import { useStorageUploads } from "@/components/storage/storage-upload-provider";
import {
  findUploadConflicts,
  getBrowserRelativePath,
  normalizeRelativePath,
  resolveUploadConflicts,
  uniqueUploadName,
  type UploadConflictDecision,
} from "@/components/storage/file-upload-helpers";

/** Uploads waiting for the person to say what happens to the names the folder already holds. */
type UploadConflictPrompt = {
  nodeId: string;
  basePath: string;
  uploads: Array<{ file: File; name: string }>;
  existing: Set<string>;
  conflicts: string[];
  index: number;
  decisions: Record<string, UploadConflictDecision>;
};
/** Listing pages read to learn the names in a folder too long for one page. */
const CONFLICT_LISTING_PAGES = 25;

/**
 * Files dropped or picked for the folder on screen: queued there, with each name the folder already holds asked
 * about first; anywhere else the upload dialog asks where they go.
 */
export function useDriveUploads({ data, canEdit, directUpload, setUploadOpen, setPendingUploadFiles }: {
  data: FilesApiResponse;
  canEdit: boolean;
  /** A node is chosen: what is dropped goes straight into the folder on screen. */
  directUpload: boolean;
  setUploadOpen: (open: boolean) => void;
  setPendingUploadFiles: (files: File[]) => void;
}) {
  const { t } = useI18n();
  const uploads = useStorageUploads();
  const [dropError, setDropError] = useState("");
  const [uploadConflict, setUploadConflict] = useState<UploadConflictPrompt | null>(null);
  const [conflictApplyAll, setConflictApplyAll] = useState(false);

  /** The names the folder on screen holds: what an upload of the same name would replace. */
  const namesInCurrentFolder = useCallback(async (nodeId: string) => {
    const names = new Set<string>();
    const shown = data.folders.length + data.files.length;
    const complete = !data.searchQuery && (!data.pagination || BigInt(data.pagination.totalItems) <= shown);
    if (!data.searchQuery) for (const entry of [...data.folders, ...data.files]) names.add(entry.name);
    if (complete) return names;
    // A search or a long folder shows only part of it: read the rest from the index.
    try {
      for (let page = 1; page <= CONFLICT_LISTING_PAGES; page++) {
        const params = new URLSearchParams({ nodeId, page: String(page), pageSize: "200", sync: "0" });
        if (data.currentPath) params.set("path", data.currentPath);
        const listing = await api.get<Pick<FilesApiResponse, "folders" | "files" | "pagination">>(`/api/files/list?${params}`);
        for (const entry of [...listing.folders, ...listing.files]) names.add(entry.name);
        if (!listing.pagination || page >= BigInt(listing.pagination.totalPages)) break;
      }
    } catch {
      // What is on screen is still checked; the server refuses to replace a file nobody was asked about.
    }
    return names;
  }, [data.currentPath, data.files, data.folders, data.pagination, data.searchQuery]);

  const enqueueUploads = useCallback((nodeId: string, basePath: string, resolved: Array<{ file: File; name: string; replace: boolean }>) => {
    try {
      if (resolved.length) {
        uploads.enqueue(resolved.map((upload) => ({ file: upload.file, path: [basePath, upload.name].filter(Boolean).join("/"), replace: upload.replace })), nodeId);
      }
    } catch (error) {
      const message = getErrorMessage(error, t("fileUploadDropzone.errorUpload"));
      setDropError(message.startsWith("storageUpload.") ? t(message) : message);
    }
  }, [t, uploads]);

  const decideUploadConflict = (decision: UploadConflictDecision) => {
    if (!uploadConflict) return;
    const settled = conflictApplyAll ? uploadConflict.conflicts.slice(uploadConflict.index) : [uploadConflict.conflicts[uploadConflict.index]!];
    const decisions = { ...uploadConflict.decisions };
    for (const name of settled) decisions[name] = decision;
    const index = uploadConflict.index + settled.length;
    if (index < uploadConflict.conflicts.length) {
      setUploadConflict({ ...uploadConflict, decisions, index });
      return;
    }
    setUploadConflict(null);
    setConflictApplyAll(false);
    enqueueUploads(uploadConflict.nodeId, uploadConflict.basePath, resolveUploadConflicts(uploadConflict.uploads, uploadConflict.existing, decisions));
  };

  /** Queue files for the folder on screen; elsewhere ask where they go. */
  const startUpload = useCallback(async (read: () => Promise<File[]> | File[]) => {
    const nodeId = data.nodeIdFilter;
    try {
      if (!canEdit) throw new Error(t("filesBrowserSpa.cannotCreateFolderNoPermission"));
      if (!nodeId || !directUpload) {
        // Keep what was dropped for the dialog: it used to open empty and the
        // user had to drop or pick the files a second time.
        setPendingUploadFiles(await read());
        setUploadOpen(true);
        return;
      }
      const files = await read();
      // One unusable path skips that file, as the upload dialog does: it
      // used to discard the whole dropped folder.
      const entries: Array<{ file: File; name: string }> = [];
      const errors: string[] = [];
      for (const file of files) {
        const name = getBrowserRelativePath(file);
        const relative = normalizeRelativePath(name);
        const path = normalizeRelativePath([data.currentPath, name].filter(Boolean).join("/"));
        if (path.ok && relative.ok && relative.path) entries.push({ file, name: relative.path });
        else if (!path.ok) errors.push(`${name}: ${t(`fileUploadDropzone.pathError.${path.reason}`)}`);
      }
      setDropError(errors.join(t("common.sentenceSeparator")));
      if (!entries.length) return;
      // A file of the same name used to be replaced without a word: ask first.
      const existing = await namesInCurrentFolder(nodeId);
      const conflicts = findUploadConflicts(entries.map((entry) => entry.name), existing);
      if (conflicts.length) {
        setConflictApplyAll(false);
        setUploadConflict({ nodeId, basePath: data.currentPath, uploads: entries, existing, conflicts, index: 0, decisions: {} });
        return;
      }
      enqueueUploads(nodeId, data.currentPath, resolveUploadConflicts(entries, existing, {}));
    } catch (error) {
      const message = getErrorMessage(error, t("fileUploadDropzone.errorUpload"));
      setDropError(message.startsWith("storageUpload.") ? t(message) : message);
    }
  }, [canEdit, data.currentPath, data.nodeIdFilter, directUpload, enqueueUploads, namesInCurrentFolder, setPendingUploadFiles, setUploadOpen, t]);

  return { dropError, setDropError, uploadConflict, setUploadConflict, conflictApplyAll, setConflictApplyAll, decideUploadConflict, startUpload };
}

/** Asks, one name at a time, what becomes of an upload whose name the folder already holds. */
export function UploadConflictDialog({ uploadConflict, conflictApplyAll, setUploadConflict, setConflictApplyAll, decideUploadConflict }: {
  uploadConflict: UploadConflictPrompt;
  conflictApplyAll: boolean;
  setUploadConflict: (next: UploadConflictPrompt | null) => void;
  setConflictApplyAll: (next: boolean) => void;
  decideUploadConflict: (decision: UploadConflictDecision) => void;
}) {
  const { t } = useI18n();
    const name = uploadConflict.conflicts[uploadConflict.index]!;
    const folder = uploadConflict.uploads.some((upload) => upload.name.startsWith(`${name}/`));
    const remaining = uploadConflict.conflicts.length - uploadConflict.index - 1;
    const cancel = () => {
      setUploadConflict(null);
      setConflictApplyAll(false);
    };
    return (
      <Dialog
        open
        size="md"
        onClose={cancel}
        title={t("storageUpload.conflict.title")}
        description={<span className="break-all">{t(folder ? "storageUpload.conflict.descriptionFolder" : "storageUpload.conflict.descriptionFile", { name })}</span>}
        footer={<>
          <ActionButton variant="ghost" onClick={cancel}>{t("storageUpload.conflict.cancelAll")}</ActionButton>
          <ActionButton variant="secondary" onClick={() => decideUploadConflict("skip")}>{t("storageUpload.conflict.skip")}</ActionButton>
          <ActionButton variant="danger" onClick={() => decideUploadConflict("replace")}>{t("storageUpload.conflict.replace")}</ActionButton>
          <ActionButton onClick={() => decideUploadConflict("rename")}>{t("storageUpload.conflict.keepBoth")}</ActionButton>
        </>}
      >
        <div className="flex flex-col gap-3 text-sm text-[var(--text-secondary)]">
          <p className="break-all">{t("storageUpload.conflict.keepBothHint", { example: uniqueUploadName(name, uploadConflict.existing, folder) })}</p>
          {remaining > 0 ? (
            <>
              <p>{t("storageUpload.conflict.remaining", { count: remaining })}</p>
              <CheckboxField
                label={t("storageUpload.conflict.applyAll", { count: remaining })}
                checked={conflictApplyAll}
                onChange={(event) => setConflictApplyAll(event.currentTarget.checked)}
              />
            </>
          ) : null}
        </div>
      </Dialog>
    );
}

/** The upload dialog: where files go when no folder on a node is on screen, or the person picks the target. */
export function DriveUploadDialog({ open, onClose, nodes, nodeId, relativeDir, uploadPathLabel, pendingFiles, onPendingFilesUsed }: {
  open: boolean;
  onClose: () => void;
  nodes: FilesApiResponse["nodes"];
  /** The node to start on; empty when none is chosen. */
  nodeId: string | undefined;
  /** The folder on that node, when the browser is inside one. */
  relativeDir: string | undefined;
  uploadPathLabel: string;
  pendingFiles: File[];
  onPendingFilesUsed: () => void;
}) {
  const { t } = useI18n();
  return (
    <Dialog
      size="2xl"
      open={open}
      onClose={onClose}
      title={t("filesBrowserSpa.uploadToPath", { path: uploadPathLabel })}
      description={t("filesBrowserSpa.uploadDescription")}
    >
      <FileUploadDropzoneLazy
        nodes={nodes}
        initialNodeId={nodeId}
        initialRelativeDir={relativeDir ?? ""}
        uploadDir={relativeDir}
        title={t("filesBrowserSpa.uploadToPath", { path: uploadPathLabel })}
        description={t("filesBrowserSpa.uploadDescription")}
        submitLabel={t("filesBrowserSpa.uploadSubmitLabel")}
        pathLabel={t("filesBrowserSpa.uploadPathLabel")}
        allowNodeSelection={true}
        embedded
        pendingFiles={pendingFiles}
        onPendingFilesUsed={onPendingFilesUsed}
        onUploadComplete={() => undefined}
      />
    </Dialog>
  );
}
