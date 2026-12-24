"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "@/lib/http/api-client";
import { useToast } from "@/components/toast-provider";
import { escapeHtml } from "@/lib/sanitize/escape-html";
import { describeFailure } from "@/lib/http/error-message";
import { copyText as copyToClipboard } from "@/lib/ui/clipboard";

import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { useImageBedNodes } from "./use-image-bed-nodes";
import { useImageBedUpload } from "./use-image-bed-upload";
import { type ImageItem, type ImageStats, type PendingDelete } from "./image-bed-types";

type TFn = (key: string, vars?: Record<string, string | number>) => string;

export type PublishForm = {
	storageNodeId: string;
	relativePath: string;
	filename: string;
	album: string;
};

const EMPTY_PUBLISH_FORM: PublishForm = {
	storageNodeId: "",
	relativePath: "",
	filename: "",
	album: "",
};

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
	const [dragOver, setDragOver] = useState(false);
	const [previewImage, setPreviewImage] = useState<ImageItem | null>(null);
	const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
	// Clear batch selection when page/filter changes so counts stay page-scoped.
	useEffect(() => {
		// eslint-disable-next-line react-hooks/set-state-in-effect -- a selection belongs to the page it was made on
		setSelectedIds(new Set());
	}, [page, search, showAll]);
	const [showStats, setShowStats] = useState(false);
	const [stats, setStats] = useState<ImageStats | null>(null);
	const [batchMode, setBatchMode] = useState(false);
	const [batchAlbum, setBatchAlbum] = useState("");
	const [showPublishModal, setShowPublishModal] = useState(false);
	const [deleting, setDeleting] = useState(false);
	const deletingRef = useRef(false);
	const [batchBusy, setBatchBusy] = useState(false);
	const [pendingPublic, setPendingPublic] = useState<{ images: ImageItem[]; copy: boolean } | null>(null);
	const selectedPrivate = images.filter(image => selectedIds.has(image.id) && !image.isPublic);
	const { run: runPublish, busyKey: publishingKey } = useAsyncAction();
	const publishing = publishingKey !== null;
	const [showLegacyUpload, setShowLegacyUpload] = useState(false);
	const [publishForm, setPublishForm] = useState<PublishForm>(EMPTY_PUBLISH_FORM);
	const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
	const batchBusyRef = useRef(false);
	// Global toast system (root ToastProvider) — same surface every other page
	// uses, instead of a page-local floating toast with its own timer.
	const { addToast } = useToast();

	const showToast = useCallback((msg: string, tone: "status" | "alert" = "status") => {
		addToast(tone === "alert" ? "error" : "success", msg);
	}, [addToast]);
	const { storageNodes, publishNodes, loadNodes, fetchStorageNodes, morePublishNodes, moreUploadNodes } = useImageBedNodes({ t, showToast });
	const { uploading, uploadForm, setUploadForm, uploadProgress, handleUpload, fileInputRef } = useImageBedUpload({ t, fetchImages, showToast });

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
		setPendingDelete({ type: "batch", count: selectedIds.size });
	}, [selectedIds.size, showToast, t]);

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
					setSelectedIds(new Set(failedIds));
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
				setSelectedIds(new Set());
				setBatchMode(false);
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
		[batchAlbum, copyLink, fetchImages, page, pendingPublic, selectedIds, showToast, t],
	);

	const confirmDelete = useCallback(async () => {
		// `deleting` is state, so it is stale for the whole tick in which the first
		// confirm fired — two calls in one tick would both pass and issue two
		// DELETEs for the same image (the second answering 404). `deletingRef` is
		// synchronously correct. The dialog already disables its confirm button on
		// `busy`, so this is not reachable through the UI; it hardens the hook for
		// programmatic callers, and mirrors `batchBusyRef` two functions below.
		if (!pendingDelete || deleting || deletingRef.current) return;
		deletingRef.current = true;
		setDeleting(true);
		const target = pendingDelete;
		// Keep pendingDelete until the request finishes so DeleteImageDialog
		// can show the busy label and block backdrop dismiss while in-flight.
		if (target.type === "single") {
			try {
				const data = await api.delete<{ cleanupPending?: boolean }>(`/api/images/${target.id}`);
				// Deleted, but some of its files are still on disk (207).
				if (data?.cleanupPending) showToast(t("imageBed.toast.deletedCleanupPending"), "alert");
				else showToast(t("imageBed.toast.deleted"));
				setPreviewImage(null);
				setPendingDelete(null);
				void fetchImages(page);
			} catch (error) {
				showToast(describeFailure(t("imageBed.toast.deleteError"), error), "alert");
			} finally {
				deletingRef.current = false;
				setDeleting(false);
			}
			return;
		}
		try {
			if (await runBatchAction("delete")) setPendingDelete(null);
		} finally {
			deletingRef.current = false;
			setDeleting(false);
		}
	}, [deleting, fetchImages, page, pendingDelete, runBatchAction, showToast, t]);

	const handlePublishFromStorage = useCallback(() => runPublish("publish", async () => {
		const result = await api.post<{ image: { isPublic: boolean }; publicUrl: string; message?: string }>("/api/images/publish-from-storage", publishForm);
		const visibility = result.image.isPublic ? "imageBed.toast.publicImage" : "imageBed.toast.privateImage";
		const summary = result.message ? t("imageBed.toast.reused") : t("imageBed.toast.published");
		showToast([summary, t(visibility), result.image.isPublic && result.publicUrl].filter(Boolean).join(" · "));
		setShowPublishModal(false);
		setPublishForm(EMPTY_PUBLISH_FORM);
		void fetchImages(1);
	}, { fallback: t("imageBed.toast.publishError"), onError: (message) => showToast(message, "alert") }), [fetchImages, publishForm, runPublish, showToast, t]);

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

	const openPublishModal = useCallback(() => {
		setShowPublishModal(true);
		return loadNodes("read", true);
	}, [loadNodes]);

	return {
		// state
		uploading,
		dragOver,
		setDragOver,
		previewImage,
		setPreviewImage,
		selectedIds,
		showStats,
		setShowStats,
		stats,
		batchMode,
		batchAlbum,
		setBatchAlbum,
		showPublishModal,
		setShowPublishModal,
		deleting,
		batchBusy,
		pendingPublic,
		setPendingPublic,
		selectedPrivate,
		publishing,
		showLegacyUpload,
		setShowLegacyUpload,
		storageNodes,
		publishNodes,
		uploadForm,
		setUploadForm,
		publishForm,
		setPublishForm,
		uploadProgress,
		pendingDelete,
		setPendingDelete,
		fileInputRef,
		// actions
		showToast,
		fetchStats,
		fetchStorageNodes,
		morePublishNodes,
		moreUploadNodes,
		handleUpload,
		requestDelete,
		requestBatchDelete,
		confirmDelete,
		runBatchAction,
		handlePublishFromStorage,
		toggleSelect,
		selectAll,
		toggleBatchMode,
		copyLink,
		copyMarkdown,
		copyHTML,
		openPublishModal,
	};
}
