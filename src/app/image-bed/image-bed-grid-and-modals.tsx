"use client";

import Image from "next/image";
import { useState, type Dispatch, type SetStateAction } from "react";
import { Dialog } from "@/components/ui/dialog";
import { useToast } from "@/components/toast-provider";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { api } from "@/lib/http/api-client";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Card } from "@/components/page-shell";
import type { ImageItem, PendingDelete } from "./image-bed-types";
import { formatImageDate, formatPublishSource } from "./image-bed-format";
import { formatBytes } from "@/lib/format/bytes";
import { useI18n } from "@/lib/i18n/use-locale";

import { ActionButton } from "@/components/action-button";
import { useLinkedStorageNodes } from "@/components/storage/use-linked-storage-nodes";
import { Notice } from "@/components/ui-primitives";
import { UI_INPUT } from "@/lib/ui/classes";
import { Check, ImageIcon, LinkIcon, Trash2 } from "@/components/icons";
import { StorageImagePicker } from "./storage-image-picker";
import { PrivateImageActions } from "./private-image-actions";

const EMPTY_PUBLISH_FORM = { storageNodeId: "", relativePath: "", filename: "", album: "" };

/** The WebP thumbnail (the preview dialog loads the original); the picture icon when it cannot be loaded. */
function GridThumbnail({ src, alt }: { src: string; alt: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <span role="img" aria-label={alt} className="absolute inset-0 grid place-items-center text-[var(--text-muted)]">
        <ImageIcon size={32} aria-hidden />
      </span>
    );
  }
  return (
    <Image src={src} alt={alt} fill unoptimized onError={() => setFailed(true)}
      sizes="(min-width: 1280px) 25vw, (min-width: 1024px) 33vw, (min-width: 640px) 50vw, 100vw"
      className="cursor-pointer object-cover transition-transform duration-200 hover:scale-105" />
  );
}

export function ImageGrid({
  images,
  loading,
  batchMode,
  selectedIds,
  canDelete,
  toggleSelect,
  setPreviewImage,
  copyLink,
  publishAndCopy,
  copyMarkdown,
  copyHTML,
  requestDelete,
}: {
  images: ImageItem[];
  loading: boolean;
  batchMode: boolean;
  selectedIds: Set<string>;
  canDelete: boolean;
  toggleSelect: (id: string) => void;
  setPreviewImage: Dispatch<SetStateAction<ImageItem | null>>;
  copyLink: (url: string) => void;
  publishAndCopy?: (image: ImageItem) => void;
  copyMarkdown: (img: ImageItem) => void;
  copyHTML: (img: ImageItem) => void;
  requestDelete: (img: ImageItem) => void;
}) {
  const { t, locale } = useI18n();
  return (
    <fieldset
      data-testid="image-bed-grid"
      disabled={loading}
      aria-busy={loading || undefined}
      className="mt-6 grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
    >
      {images.map((img) => (
        <Card key={img.id}>
          <div className="group relative mb-3 aspect-square overflow-hidden rounded-lg bg-[var(--input-bg)]">
            <button type="button"
              role={batchMode ? "checkbox" : undefined} aria-checked={batchMode ? selectedIds.has(img.id) : undefined}
              aria-label={batchMode ? t("imageBedPage.image.select", { name: img.filename }) : img.filename}
              onClick={() => batchMode ? toggleSelect(img.id) : setPreviewImage(img)}
              className="relative h-full min-h-11 w-full min-w-11 focus-visible:outline-2 focus-visible:-outline-offset-2"
            >
              {batchMode && <span aria-hidden className={`pointer-events-none absolute left-2 top-2 z-10 grid size-6 place-items-center rounded border-2 ${selectedIds.has(img.id) ? "bg-[var(--accent)] text-[var(--on-accent)]" : "bg-[var(--overlay)]"}`}>
                {selectedIds.has(img.id) && <Check size={14} />}
              </span>}
              <GridThumbnail src={`${img.publicUrl}${img.publicUrl.includes("?") ? "&" : "?"}thumb=1`} alt={img.filename} />
            </button>
            {!batchMode && (
              <div
                data-testid="image-card-overlay"
                onClick={(event) => {
                  if (!loading && event.target === event.currentTarget) setPreviewImage(img);
                }}
                className="absolute inset-x-0 bottom-0 flex items-center justify-center gap-1 bg-[var(--surface)] p-2 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100"
              >
                {!img.isPublic ? <PrivateImageActions image={img} publishAndCopy={publishAndCopy} /> : <>
                {/* What each copies stands on it: "M↓" and "H" had to be tried out. */}
                <ActionButton type="button" size="sm" variant="secondary" className="max-md:min-h-11" icon={<LinkIcon size={13} aria-hidden />}
                  onClick={() => copyLink(img.publicUrl)} aria-label={t("imageBedPage.copy.title.url")}>
                  {t("imageBedPage.copy.link")}
                </ActionButton>
                <ActionButton type="button" size="sm" variant="secondary" className="max-md:min-h-11" onClick={() => copyMarkdown(img)} aria-label={t("imageBedPage.copy.title.markdown")}>
                  Markdown
                </ActionButton>
                <ActionButton type="button" size="sm" variant="secondary" className="max-md:min-h-11" onClick={() => copyHTML(img)} aria-label={t("imageBedPage.copy.title.html")}>
                  HTML
                </ActionButton>
                </>}
                {canDelete && (
                  <ActionButton type="button" size="sm" variant="danger" className="max-md:min-h-11 max-md:min-w-11"
                    onClick={() => requestDelete(img)} square
                    title={t("imageBedPage.image.delete.aria")}
                    aria-label={t("imageBedPage.image.delete.aria")}
                  >
                    <Trash2 size={14} aria-hidden />
                  </ActionButton>
                )}
              </div>
            )}
          </div>
          <div
            className="truncate text-xs text-[var(--text-secondary)]"
            title={img.filename}
          >
            {img.filename}
          </div>
          <div
            className="mt-1 truncate text-xs text-[var(--text-muted)]"
            title={formatPublishSource(img, t)}
          >
            {t("imageBedPage.image.source")} {formatPublishSource(img, t)}
          </div>
          <div className="mt-2 space-y-2">
            <span className="block text-xs text-[var(--text-muted)]">
              {formatBytes(img.sizeBytes)} · {formatImageDate(img.createdAt, locale)}
            </span>
            <div className="flex min-w-0 items-start gap-1.5">
              {img.album && (
                <span title={img.album} className="min-w-0 truncate rounded bg-[var(--surface-hover)] px-1.5 py-0.5 text-xs text-[var(--text-muted)]">
                  {img.album}
                </span>
              )}
              <span
                className={`shrink-0 rounded px-1.5 py-0.5 text-xs ${img.isPublic ? "bg-[var(--success-bg)] text-[var(--success)]" : "bg-[var(--surface-hover)] text-[var(--text-muted)]"}`}
              >
                {img.isPublic
                  ? t("imageBedPage.image.public")
                  : t("imageBedPage.image.private")}
              </span>
            </div>
          </div>
        </Card>
      ))}
    </fieldset>
  );
}

/** Publishes a picture that is on a storage node: the dialog keeps its form and its request. */
export function PublishFromStorageModal({ onClose, onPublished }: { onClose: () => void; onPublished: () => void }) {
  const { t } = useI18n();
  const nodes = useLinkedStorageNodes("read");
  const { addToast } = useToast();
  const [publishForm, setPublishForm] = useState(EMPTY_PUBLISH_FORM);
  const { run, busyKey } = useAsyncAction();
  const publishing = busyKey !== null;
  const handlePublishFromStorage = () => run("publish", async () => {
    const result = await api.post<{ image: { isPublic: boolean }; publicUrl: string; message?: string }>("/api/images/publish-from-storage", publishForm);
    const visibility = result.image.isPublic ? "imageBed.toast.publicImage" : "imageBed.toast.privateImage";
    const summary = result.message ? t("imageBed.toast.reused") : t("imageBed.toast.published");
    addToast("success", [summary, t(visibility), result.image.isPublic && result.publicUrl].filter(Boolean).join(" · "));
    onPublished();
  }, { fallback: t("imageBed.toast.publishError"), onError: (message) => addToast("error", message) });
  return (
    <Dialog
      open
      onClose={() => { if (!publishing) onClose(); }}
      busy={publishing}
      title={t("imageBedPage.publishFromStorage.title")}
      footer={<>
        <ActionButton variant="secondary" onClick={onClose} disabled={publishing}>
          {t("imageBedPage.publishFromStorage.cancel")}
        </ActionButton>
        <ActionButton
          type="button"
          onClick={() => void handlePublishFromStorage()}
          loading={publishing}
          disabled={!publishForm.storageNodeId || !publishForm.relativePath}>
          {t("imageBedPage.publishFromStorage.submit")}
        </ActionButton>
      </>}
    >
        <div className="space-y-4">
          <div>
            <label
              className="ui-label mb-1 block"
              htmlFor="imageBedPublishNode"
            >
              {t("imageBedPage.publishFromStorage.node")}
            </label>
            <select
              id="imageBedPublishNode"
              value={publishForm.storageNodeId}
              onChange={(e) =>
                // A path belongs to its node: another node starts without one.
                setPublishForm({
                  ...publishForm,
                  storageNodeId: e.target.value,
                  relativePath: "",
                })
              }
              className={UI_INPUT}
            >
              <option value="">
                {t("imageBedPage.publishFromStorage.nodePlaceholder")}
              </option>
              {(nodes.data ?? []).map((n) => (
                <option key={n.id} value={n.id}>
                  {n.serverName ? `${n.name} · ${n.serverName}` : n.name}
                </option>
              ))}
            </select>
            {nodes.error ? (
              <Notice tone="danger" compact className="mt-2" action={{ label: t("common.retry"), onClick: () => void nodes.reload(), disabled: nodes.loading }}>{nodes.error}</Notice>
            ) : nodes.data?.length === 0 ? (
              <Notice tone="warning" compact className="mt-2">{t("imageBed.toast.noPublishNodes")}</Notice>
            ) : null}
          </div>
          {/* Browse the node for the image; the path can still be typed below. */}
          <div className="space-y-1.5">
            <span className="ui-label block">{t("imageBedPage.picker.title")}</span>
            <StorageImagePicker
              nodeId={publishForm.storageNodeId}
              selectedPath={publishForm.relativePath}
              onPick={(relativePath) => setPublishForm((form) => ({ ...form, relativePath }))}
            />
          </div>
          <div>
            <label
              className="ui-label mb-1 block"
              htmlFor="imageBedPublishPath"
            >
              {t("imageBedPage.publishFromStorage.path")}
            </label>
            <input
              id="imageBedPublishPath"
              type="text"
              value={publishForm.relativePath}
              onChange={(e) =>
                setPublishForm({ ...publishForm, relativePath: e.target.value })
              }
              placeholder="images/photo.png"
              className={UI_INPUT}
            />
          </div>
          <div>
            <label
              className="ui-label mb-1 block"
              htmlFor="imageBedPublishFilename"
            >
              {t("imageBedPage.publishFromStorage.filename")}
            </label>
            <input
              id="imageBedPublishFilename"
              type="text"
              value={publishForm.filename}
              onChange={(e) =>
                setPublishForm({ ...publishForm, filename: e.target.value })
              }
              placeholder={t(
                "imageBedPage.publishFromStorage.filenamePlaceholder",
              )}
              className={UI_INPUT}
            />
          </div>
          <div>
            <label
              className="ui-label mb-1 block"
              htmlFor="imageBedPublishAlbum"
            >
              {t("imageBedPage.publishFromStorage.album")}
            </label>
            <input
              id="imageBedPublishAlbum"
              type="text"
              value={publishForm.album}
              onChange={(e) =>
                setPublishForm({ ...publishForm, album: e.target.value })
              }
              placeholder={t(
                "imageBedPage.publishFromStorage.albumPlaceholder",
              )}
              className={UI_INPUT}
            />
          </div>
        </div>
    </Dialog>
  );
}

export function DeleteImageDialog({
  pendingDelete,
  confirmDelete,
  onClose,
}: {
  pendingDelete: PendingDelete;
  confirmDelete: () => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useI18n();

  return (
    <ConfirmDialog
      open
      ariaLabel={pendingDelete.type === "single" ? t("imageBedPage.delete.ariaLabel.single") : t("imageBedPage.delete.ariaLabel.batch")}
      title={pendingDelete.type === "single" ? t("imageBedPage.delete.title.single") : t("imageBedPage.delete.title.batch")}
      description={pendingDelete.type === "single" ? t("imageBedPage.delete.desc.singleWithName", { filename: pendingDelete.filename }) : t("imageBedPage.delete.desc.batchWithCount", { count: pendingDelete.ids.size })}
      cancelLabel={t("imageBedPage.delete.cancel")}
      confirmLabel={t("common.confirmDelete")}
      busyLabel={t("imageBedPage.delete.deleting")}
      errorFallback={t("imageBed.toast.deleteError")}
      onCancel={onClose}
      onConfirm={confirmDelete}
    />
  );
}
