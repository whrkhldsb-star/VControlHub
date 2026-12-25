"use client";

import { useRef, useState, type DragEvent } from "react";

import { ImageIcon, RefreshCw } from "@/components/icons";
import { useLinkedStorageNodes } from "@/components/storage/use-linked-storage-nodes";
import { FormField, IconButton, Notice, ProgressBar } from "@/components/ui-primitives";
import { formatBytes } from "@/lib/format/bytes";
import { getStorageDriverLabel } from "@/lib/i18n/domain-labels";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { MAX_IMAGE_UPLOAD_BYTES } from "@/lib/upload/types";

import { CHUNKED_THRESHOLD_BYTES, useImageUploadQueue, type ImageUploadItem, type ImageUploadProgress } from "./use-image-upload-queue";

const STATUS_CLASS: Record<ImageUploadItem["status"], string> = {
  pending: "text-[var(--text-muted)]",
  uploading: "text-[var(--color-action-text)]",
  success: "text-[var(--success)]",
  error: "text-[var(--danger)]",
};

function UploadQueue({ progress, uploading }: { progress: ImageUploadProgress; uploading: boolean }) {
  const { t } = useI18n();
  const { success, failure, items } = progress;
  const summary = uploading
    ? t("imageUpload.current", { current: progress.current, total: items.length })
    : t(success > 0 ? "imageUpload.done" : "imageUpload.allFailed", { success, failure });
  return (
    <div role="status" aria-label={t("imageUpload.progress")} data-inset className="space-y-2 p-3 text-xs text-[var(--text-secondary)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm">{summary}</span>
        {uploading ? <span className="text-[var(--text-muted)]">{t("imageUpload.counts", { success, failure })}</span> : null}
      </div>
      <ProgressBar value={success + failure} max={items.length} label={t("imageUpload.progress")} />
      <ul className="space-y-1">
        {items.map((item, index) => {
          const text = item.message ? `${item.name} · ${item.message}` : item.name;
          return (
            <li key={`${item.name}-${index}`} className="flex items-center justify-between gap-3">
              <span className="min-w-0 truncate" title={text}>{text}</span>
              <span className={cn("shrink-0", STATUS_CLASS[item.status])}>{t(`imageUpload.status.${item.status}`)}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * Pictures from this device into the image bed, one after the other: where they go (a storage node and directory
 * for a linked copy, an album), a drop zone, and how each one went. `onUploaded` runs once a selection has put at
 * least one picture in.
 */
export function ImageUploadPanel({ onUploaded }: { onUploaded: () => void }) {
  const { t } = useI18n();
  const nodes = useLinkedStorageNodes("write");
  const { progress, uploading, upload } = useImageUploadQueue();
  const [storageNodeId, setStorageNodeId] = useState("");
  const [relativePath, setRelativePath] = useState("image-bed");
  const [album, setAlbum] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const picker = useRef<HTMLInputElement>(null);

  async function send(files: File[]) {
    const result = await upload(files, { storageNodeId, relativePath: relativePath.trim(), album: album.trim() });
    if (result && result.success > 0) onUploaded();
  }
  function drop(event: DragEvent) {
    event.preventDefault();
    setDragOver(false);
    void send(Array.from(event.dataTransfer.files));
  }

  return (
    <div className="space-y-3">
      <div className="grid gap-2 sm:grid-cols-3">
        <FormField htmlFor="image-upload-node" label={t("imageUpload.node")}>
          <div className="flex items-center gap-1">
            <select id="image-upload-node" value={storageNodeId} onChange={(event) => setStorageNodeId(event.target.value)} className={UI_INPUT}>
              <option value="">{t("imageUpload.defaultNode")}</option>
              {(nodes.data ?? []).map((node) => (
                <option key={node.id} value={node.id}>{[node.name, getStorageDriverLabel(t, node.driver), node.serverName].filter(Boolean).join(" · ")}</option>
              ))}
            </select>
            <IconButton label={t("imageUpload.refreshNodes")} onClick={() => void nodes.reload()} disabled={nodes.loading}><RefreshCw size={16} aria-hidden /></IconButton>
          </div>
        </FormField>
        {/* The directory names where the linked copy goes; without a node there is no copy to place. */}
        {storageNodeId ? (
          <FormField htmlFor="image-upload-path" label={t("imageUpload.directory")}>
            <input id="image-upload-path" type="text" value={relativePath} onChange={(event) => setRelativePath(event.target.value)} placeholder={t("imageUpload.directoryPlaceholder")} className={UI_INPUT} />
          </FormField>
        ) : null}
        <FormField htmlFor="image-upload-album" label={t("imageUpload.album")}>
          <input id="image-upload-album" type="text" value={album} maxLength={128} onChange={(event) => setAlbum(event.target.value)} className={UI_INPUT} />
        </FormField>
      </div>
      {nodes.error ? (
        <Notice tone="danger" compact action={{ label: t("common.retry"), onClick: () => void nodes.reload(), disabled: nodes.loading }}>{nodes.error}</Notice>
      ) : null}
      {storageNodeId ? null : <p className="text-xs text-[var(--text-secondary)]">{t("imageUpload.defaultDestination")}</p>}
      <button
        type="button"
        data-dropzone=""
        data-drag-over={dragOver ? "" : undefined}
        disabled={uploading}
        onDragOver={(event) => { event.preventDefault(); setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={drop}
        onClick={() => picker.current?.click()}
        className="w-full"
      >
        <ImageIcon aria-hidden />
        <span className="block text-sm font-medium">{t(uploading ? "imageUpload.uploading" : "imageUpload.choose")}</span>
        <span className="block text-xs text-[var(--text-muted)]">
          {t("imageUpload.limits", { max: formatBytes(MAX_IMAGE_UPLOAD_BYTES), chunked: formatBytes(CHUNKED_THRESHOLD_BYTES) })}
        </span>
      </button>
      <input
        ref={picker}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = "";
          void send(files);
        }}
      />
      {progress ? <UploadQueue progress={progress} uploading={uploading} /> : null}
    </div>
  );
}
