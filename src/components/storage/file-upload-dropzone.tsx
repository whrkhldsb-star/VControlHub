"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatBytes } from "@/lib/format/bytes";
import { useRouter } from "next/navigation";
import { Folder as FolderUp, Upload } from "@/components/icons";
import { useI18n } from "@/lib/i18n/use-locale";
import {
  DEFAULT_NODE,
  getBrowserRelativePath,
  normalizeRelativePath,
  type StorageUploadNode,
  type UploadMessage,
} from "./file-upload-helpers";
import { UI_INPUT } from "@/lib/ui/classes";
import { ActionButton } from "@/components/action-button";
import { Notice } from "@/components/ui-primitives";
import { getStorageDriverLabel } from "@/lib/i18n/domain-labels";
import { findStorageDriverCapabilities, isStorageDriverName } from "@/lib/storage/client";
import { UploadQueueItems, useStorageUploads } from "./storage-upload-provider";
import { readDroppedFiles } from "./storage-drop-files";

type DropzoneProps = {
  nodes: StorageUploadNode[];
  initialNodeId?: string;
  uploadDir?: string;
  initialRelativeDir?: string;
  title: string;
  description: string;
  submitLabel: string;
  pathLabel: string;
  allowNodeSelection?: boolean;
  embedded?: boolean;
  /**
   * Files dropped before a target was chosen (the all-locations root). They
   * wait here until the user picks a node and confirms; they used to be
   * dropped and the dialog opened empty.
   */
  pendingFiles?: File[];
  onPendingFilesUsed?: () => void;
  onUploadComplete?: (payload: {
    relativePath?: string;
    size?: number;
  }) => void;
};

function useDropzoneUploads({ initialNodeId, nodes, uploadDir, initialRelativeDir = "", onUploadComplete }: DropzoneProps) {
  const router = useRouter();
  const { t } = useI18n();
  const queue = useStorageUploads();
  const inputRef = useRef<HTMLInputElement>(null);
  const directoryInputRef = useRef<HTMLInputElement>(null);
  const defaultNodeId = initialNodeId ??
    nodes.find((node) => findStorageDriverCapabilities(node.driver)?.transport === "filesystem")?.id ??
    DEFAULT_NODE;
  const [selectedNodeId, setSelectedNodeId] = useState(defaultNodeId);
  const [previousNode, setPreviousNode] = useState(initialNodeId);
  if (previousNode !== initialNodeId) {
    setPreviousNode(initialNodeId);
    setSelectedNodeId(defaultNodeId);
  }
  const [relativeDir, setRelativeDir] = useState(initialRelativeDir);
  const [dragActive, setDragActive] = useState(false);
  const [message, setMessage] = useState<UploadMessage>(null);
  const [ids, setIds] = useState<string[]>([]);
  const [selection, setSelection] = useState<{ ids: string[]; rejected: string[] }>({ ids: [], rejected: [] });
  const completed = useRef(new Set<string>());
  const effectiveRelativeDir = uploadDir ?? relativeDir;
  const selectedNode = useMemo(
    () => nodes.find((node) => node.id === selectedNodeId),
    [nodes, selectedNodeId],
  );
  const uploadEnabled = !!selectedNode && isStorageDriverName(selectedNode.driver);
  const latest = useRef({ onUploadComplete, router });
  useEffect(() => {
    latest.current = { onUploadComplete, router };
  }, [onUploadComplete, router]);
  useEffect(() => {
    const notify = () => {
      const items = queue.getSnapshot();
      for (const item of items) {
        if (item.state !== "success" || completed.current.has(item.id) || !ids.includes(item.id))
          continue;
        completed.current.add(item.id);
        if (latest.current.onUploadComplete)
          latest.current.onUploadComplete({
            relativePath: item.path,
            size: item.size,
          });
        else latest.current.router.refresh();
      }
      const batch = items.filter(item => selection.ids.includes(item.id));
      const { rejected } = selection;
      if (
        !batch.length ||
        batch.some((item) =>
          ["pending", "uploading", "finalizing", "paused"].includes(item.state),
        )
      )
        return;
      const success = batch.filter((item) => item.state === "success").length;
      const total = batch.length + rejected.length;
      const failure = total - success;
      const key =
        total === 1 && success === 1
          ? "singleSuccess"
          : failure === 0
            ? "allSuccess"
            : success
              ? "partialSuccess"
              : "failed";
      setMessage({
        type: failure ? "error" : "success",
        // The translator fills the sentence in literally: a file named "cost$$.xlsx" used to be shown as "cost$.xlsx".
        text: t(`fileUploadDropzone.summary.${key}`, {
          path: batch[0]!.path,
          size: formatBytes(batch[0]!.size),
          success,
          failure,
          total,
        }) + (rejected.length ? ` · ${rejected[0]}` : ""),
      });
    };
    const unsubscribe = queue.subscribe(notify);
    notify();
    return unsubscribe;
  }, [queue, ids, selection, t]);

  function uploadFiles(files: File[]) {
    try {
      if (!uploadEnabled)
        throw new Error(
          t(
            selectedNodeId
              ? "fileUploadDropzone.errorUnsupportedNode"
              : "fileUploadDropzone.errorNoNode",
          ),
        );
      const base = normalizeRelativePath(effectiveRelativeDir);
      if (!base.ok)
        throw new Error(t(`fileUploadDropzone.pathError.${base.reason}`));
      const valid: Array<{ file: File; path: string; replace: false }> = [];
      const errors: string[] = [];
      for (const file of files) {
        const normalized = normalizeRelativePath(
          [base.path, getBrowserRelativePath(file)].filter(Boolean).join("/"),
        );
        if (!normalized.ok)
          errors.push(t(`fileUploadDropzone.pathError.${normalized.reason}`));
        else valid.push({ file, path: normalized.path, replace: false });
      }
      const nextIds = valid.length ? queue.enqueue(valid, selectedNodeId) : [];
      setSelection({ ids: nextIds, rejected: errors });
      setIds((prev) => [...prev, ...nextIds]);
      setMessage(
        errors.length ? { type: "error", text: errors.join(t("common.sentenceSeparator")) } : null,
      );
    } catch (error) {
      setSelection({ ids: [], rejected: [] });
      const text =
        error instanceof Error
          ? error.message
          : t("fileUploadDropzone.errorUpload");
      setMessage({
        type: "error",
        text: text.startsWith("storageUpload.") ? t(text) : text,
      });
    }
  }

  return {
    t, queue, inputRef, directoryInputRef, selectedNodeId, setSelectedNodeId, setRelativeDir,
    dragActive, setDragActive, message, setMessage, ids, effectiveRelativeDir, uploadEnabled,
    uploadFiles,
  };
}

export function FileUploadDropzone(props: DropzoneProps) {
  const {
    title, description, submitLabel, pathLabel, allowNodeSelection = true, embedded = false,
    pendingFiles, onPendingFilesUsed, nodes, uploadDir,
  } = props;
  const {
    t, queue, inputRef, directoryInputRef, selectedNodeId, setSelectedNodeId, setRelativeDir,
    dragActive, setDragActive, message, setMessage, ids, effectiveRelativeDir, uploadEnabled,
    uploadFiles,
  } = useDropzoneUploads(props);

  return (
    <section className={embedded ? "" : "border-t border-[var(--border)] py-6"}>
      {!embedded ? (
        <div>
          <h2 className="ui-title-section">{title}</h2>
          <p className="text-sm text-[var(--text-secondary)]">{description}</p>
        </div>
      ) : null}
      <div
        className={`mt-4 grid gap-4 ${allowNodeSelection ? "md:grid-cols-2" : ""}`}
      >
        {allowNodeSelection ? (
          <label className="ui-label grid min-w-0 gap-2">
            <span>{t("fileUploadDropzone.uploadToNode")}</span>
            <select
              aria-label={t("fileUploadDropzone.uploadToNode")}
              value={selectedNodeId}
              onChange={(event) => setSelectedNodeId(event.currentTarget.value)}
              className={UI_INPUT}
            >
              <option value="">
                {t("fileUploadDropzone.selectStorageNode")}
              </option>
              {nodes.map((node) => (
                <option key={node.id} value={node.id}>
                  {node.name} · {getStorageDriverLabel(t, node.driver)}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <label className="ui-label grid min-w-0 gap-2">
          <span>{pathLabel}</span>
          <input
            aria-label={pathLabel}
            value={effectiveRelativeDir}
            readOnly={uploadDir !== undefined || !allowNodeSelection}
            onChange={(event) => setRelativeDir(event.currentTarget.value)}
            className={UI_INPUT}
            placeholder={t("fileUploadDropzone.pathPlaceholder")}
          />
        </label>
      </div>
      <input
        ref={inputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(event) => {
          uploadFiles(Array.from(event.currentTarget.files ?? []));
          event.currentTarget.value = "";
        }}
      />
      <input
        ref={directoryInputRef}
        type="file"
        multiple
        className="hidden"
        aria-label={t("fileUploadDropzone.selectFolderAriaLabel")}
        {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
        onChange={(event) => {
          uploadFiles(Array.from(event.currentTarget.files ?? []));
          event.currentTarget.value = "";
        }}
      />
      <button
        type="button"
        aria-label={submitLabel}
        onClick={() => inputRef.current?.click()}
        disabled={!uploadEnabled}
        onDragOver={(event) => {
          event.preventDefault();
          setDragActive(true);
        }}
        onDragLeave={() => setDragActive(false)}
        onDrop={async (event) => {
          event.preventDefault();
          event.stopPropagation();
          setDragActive(false);
          try {
            uploadFiles(await readDroppedFiles(event.dataTransfer));
          } catch (error) {
            setMessage({
              type: "error",
              text:
                error instanceof Error
                  ? t(error.message)
                  : t("fileUploadDropzone.errorUpload"),
            });
          }
        }}
        data-dropzone=""
        data-drag-over={dragActive ? "" : undefined}
        className="mt-4"
      >
        <Upload aria-hidden />
        <span className="text-sm font-medium">{submitLabel}</span>
        {!uploadEnabled ? (
          <span className="text-xs">
            {t(
              selectedNodeId
                ? "fileUploadDropzone.errorUnsupportedNode"
                : "fileUploadDropzone.errorNoNode",
            )}
          </span>
        ) : null}
      </button>
      <ActionButton
        variant="outline"
        className="mt-3"
        onClick={() => directoryInputRef.current?.click()}
        disabled={!uploadEnabled}
      >
        <FolderUp size={16} />
        {t("fileUploadDropzone.selectFolder")}
      </ActionButton>
      {pendingFiles?.length ? (
        <Notice tone="info" className="mt-4" data-testid="pending-upload-files">
          <p>{t("fileUploadDropzone.pendingFiles", { count: String(pendingFiles.length) })}</p>
          <p className="mt-1 truncate text-xs text-[var(--text-muted)]">
            {[...pendingFiles.slice(0, 5).map((file) => getBrowserRelativePath(file)), ...(pendingFiles.length > 5 ? ["…"] : [])].join(t("common.listSeparator"))}
          </p>
          <ActionButton
            className="mt-3"
            disabled={!uploadEnabled}
            onClick={() => {
              uploadFiles(pendingFiles);
              onPendingFilesUsed?.();
            }}
          >
            <Upload size={16} />
            {t("fileUploadDropzone.uploadPending", { count: String(pendingFiles.length) })}
          </ActionButton>
        </Notice>
      ) : null}
      {message ? (
        <Notice
          tone={message.type === "success" ? "success" : "danger"}
          className="mt-4"
        >
          {message.text}
        </Notice>
      ) : null}
      <UploadQueueItems queue={queue} ids={ids} />
    </section>
  );
}
