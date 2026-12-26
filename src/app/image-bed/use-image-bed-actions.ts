"use client";

import { useCallback, useRef, useState } from "react";

import { api } from "@/lib/http/api-client";
import { useToast } from "@/components/toast-provider";
import { escapeHtml } from "@/lib/sanitize/escape-html";
import { describeFailure } from "@/lib/http/error-message";
import { copyText as copyToClipboard } from "@/lib/ui/clipboard";

import { type ImageItem, type ImageStats, type PendingDelete } from "./image-bed-types";

type TFn = (key: string, vars?: Record<string, string | number>) => string;

function useBatchSelection(images: ImageItem[], page: number, search: string, showAll: boolean) {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const scope = JSON.stringify([page, search.trim(), showAll]);
  const [previousScope, setPreviousScope] = useState(scope);
  if (scope !== previousScope) {
    setPreviousScope(scope);
    setSelectedIds(new Set());
  } else if (selectedIds.size) {
    // An upload or a deletion can change the rows without changing the page number.
    const retained = new Set(images.filter(image => selectedIds.has(image.id)).map(image => image.id));
    if (retained.size !== selectedIds.size) setSelectedIds(retained);
  }
  const [batchMode, setBatchMode] = useState(false);
  const toggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const selectAll = useCallback(() => {
    if (images.length === 0) return;
    setSelectedIds((prev) =>
      prev.size === images.length ? new Set() : new Set(images.map((i) => i.id)),
    );
  }, [images]);

  // Entering or leaving batch mode starts from an empty selection. (Both branches of the updater cleared it,
  // from inside the updater: one plain update says the same.)
  const toggleBatchMode = useCallback(() => {
    setBatchMode((prev) => !prev);
    setSelectedIds(new Set());
  }, []);

  const finishBatch = useCallback((failedIds: string[] = []) => {
    setSelectedIds(new Set(failedIds));
    if (failedIds.length === 0) setBatchMode(false);
  }, []);
  return { selectedIds, batchMode, toggleSelect, selectAll, toggleBatchMode, finishBatch };
}

/**
 * Business actions for the image-bed page.
 * Keeps network + selection/upload state out of the page shell so the
 * client component is mostly layout composition.
 */
export function useImageBedActions({
  t,
  search,
  page,
  showAll,
  images,
  fetchImages,
}: {
  t: TFn;
  search: string;
  page: number;
  showAll: boolean;
  images: ImageItem[];
  fetchImages: (p?: number) => Promise<void> | void;
}) {
  const [previewImage, setPreviewImage] = useState<ImageItem | null>(null);
  const { selectedIds, batchMode, toggleSelect, selectAll, toggleBatchMode, finishBatch } =
    useBatchSelection(images, page, search, showAll);
  const [showStats, setShowStats] = useState(false);
  const [stats, setStats] = useState<ImageStats | null>(null);
  const [batchAlbum, setBatchAlbum] = useState("");
  const [batchBusy, setBatchBusy] = useState(false);
  const [pendingPublic, setPendingPublic] = useState<{ images: ImageItem[]; copy: boolean } | null>(null);
  const selectedPrivate = images.filter(image => selectedIds.has(image.id) && !image.isPublic);
  const [stagedDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  // Each selection change replaces the set. A different set needs its own confirmation, even at the same count.
  const pendingDelete = stagedDelete?.type === "batch" && stagedDelete.ids !== selectedIds ? null : stagedDelete;
  const batchBusyRef = useRef(false);
  // Global toast system (root ToastProvider) — same surface every other page
  // uses, instead of a page-local floating toast with its own timer.
  const { addToast } = useToast();

  const showToast = useCallback((msg: string, tone: "status" | "alert" = "status") => {
    addToast(tone === "alert" ? "error" : "success", msg);
  }, [addToast]);

  const fetchStats = useCallback(async () => {
    try {
      const data = await api.get<ImageStats>("/api/images/stats");
      setStats(data);
      setShowStats(true);
    } catch (error) {
      showToast(describeFailure(t("imageBed.toast.fetchStatsFailed"), error), "alert");
    }
  }, [showToast, t]);



  const requestDelete = useCallback((img: ImageItem) => {
    setPendingDelete({ type: "single", id: img.id, filename: img.filename });
  }, []);

  const requestBatchDelete = useCallback(() => {
    if (selectedIds.size === 0) {
      showToast(t("imageBed.toast.selectFirst"), "alert");
      return;
    }
    setPendingDelete({ type: "batch", ids: selectedIds });
  }, [selectedIds, showToast, t]);

  const copyText = useCallback(async (text: string, successKey: string) => {
    if (await copyToClipboard(text)) showToast(t(successKey));
    else showToast(t("imageBed.toast.copyFailed"), "alert");
  }, [showToast, t]);

  const copyLink = useCallback((url: string) =>
    copyText(`${window.location.origin}${url}`, "imageBed.toast.urlCopied"), [copyText]);

  const runBatchAction = useCallback(
    async (action: "delete" | "moveAlbum" | "setPrivate" | "setPublic") => {
      // Only publish the files named in the confirmation, even after a list refresh.
      const ids = action === "setPublic" ? pendingPublic?.images.map(image => image.id) ?? [] : Array.from(selectedIds);
      if (ids.length === 0) {
        showToast(t("imageBed.toast.selectFirst"), "alert");
        return false;
      }
      if (batchBusyRef.current) return false;
      batchBusyRef.current = true;
      setBatchBusy(true);
      try {
        const body: Record<string, unknown> = { action, ids };
        if (action === "moveAlbum") body.album = batchAlbum;
        const data = await api.post<{ failedFileIds?: string[]; deleted?: number; updated?: number; cleanupPending?: boolean }>("/api/images/batch", body);
        // A partly failed delete answers 207: the images whose files could
        // not be removed are still there. Say so and keep them selected for
        // another try, instead of reporting success and clearing the choice.
        const failedIds: string[] = Array.isArray(data.failedFileIds) ? data.failedFileIds : [];
        if (action === "delete" && !data.cleanupPending && failedIds.length > 0) {
          showToast(t("imageBed.toast.batchPartial", { deleted: data.deleted ?? 0, failed: failedIds.length }), "alert");
          finishBatch(failedIds);
          void fetchImages(page);
          return true;
        }
        // Deleted, but a copy in a storage folder could not be removed (207): the same notice as for one image.
        if (action === "delete" && data.cleanupPending) {
          showToast(t("imageBed.toast.deletedCleanupPending"), "alert");
        } else if (action === "setPublic" || action === "setPrivate") {
          setPendingPublic(null);
          const image = pendingPublic?.copy && pendingPublic.images[0];
          if (action === "setPublic" && image && data.updated === 1) {
            setPreviewImage(current => current?.id === image.id ? { ...current, isPublic: true } : current);
            await copyLink(image.publicUrl);
          } else {
            showToast(t(action === "setPublic" ? "imageBedPage.batch.madePublic" : "imageBedPage.batch.madePrivate", { count: data.updated ?? 0 }));
          }
        } else {
          showToast(t("imageBedPage.batchSuccess", { count: data.deleted || data.updated || 0 }));
        }
        finishBatch();
        void fetchImages(page);
        return true;
      } catch (error) {
        showToast(describeFailure(t("imageBed.toast.batchError"), error), "alert");
        return false;
      } finally {
        batchBusyRef.current = false;
        setBatchBusy(false);
      }
    },
    [batchAlbum, copyLink, fetchImages, finishBatch, page, pendingPublic, selectedIds, showToast, t],
  );

  // The dialog that asks stays busy until this settles, takes no second press, and says a refusal itself.
  const confirmDelete = useCallback(async () => {
    if (!pendingDelete) return;
    if (pendingDelete.type === "batch") {
      if (await runBatchAction("delete")) setPendingDelete(null);
      return;
    }
    const data = await api.delete<{ cleanupPending?: boolean }>(`/api/images/${pendingDelete.id}`);
    // Deleted, but some of its files are still on disk (207).
    if (data?.cleanupPending) showToast(t("imageBed.toast.deletedCleanupPending"), "alert");
    else showToast(t("imageBed.toast.deleted"));
    setPreviewImage(null);
    setPendingDelete(null);
    void fetchImages(page);
  }, [fetchImages, page, pendingDelete, runBatchAction, showToast, t]);

  const copyMarkdown = useCallback(
    (img: ImageItem) => {
      const fullUrl = `${window.location.origin}${img.publicUrl}`;
      // Markdown, not HTML: escaping "&" here put "&amp;" into the alt text.
      const label = img.filename.replace(/[[\]\\]/g, "\\$&").replace(/[\r\n]/g, " ");
      return copyText(`![${label}](${fullUrl})`, "imageBed.toast.markdownCopied");
    },
    [copyText],
  );

  const copyHTML = useCallback(
    (img: ImageItem) => {
      const fullUrl = `${window.location.origin}${img.publicUrl}`;
      return copyText(`<img src="${escapeHtml(fullUrl)}" alt="${escapeHtml(img.filename)}" />`, "imageBed.toast.htmlCopied");
    },
    [copyText],
  );

  return {
    // state
    previewImage,
    setPreviewImage,
    selectedIds,
    showStats,
    setShowStats,
    stats,
    batchMode,
    batchAlbum,
    setBatchAlbum,
    batchBusy,
    pendingPublic,
    setPendingPublic,
    selectedPrivate,
    pendingDelete,
    setPendingDelete,
    // actions
    showToast,
    fetchStats,
    requestDelete,
    requestBatchDelete,
    confirmDelete,
    runBatchAction,
    toggleSelect,
    selectAll,
    toggleBatchMode,
    copyLink,
    copyMarkdown,
    copyHTML,
  };
}
