"use client";

import { useCallback, useRef, useState } from "react";

import { api } from "@/lib/http/api-client";
import { withRateLimitRetry } from "@/components/storage/rate-limit-retry";

import { getErrorMessage, type UploadProgress } from "./image-bed-types";

type TFn = (key: string, vars?: Record<string, string | number>) => string;

/** Uploads picked or dropped image files one by one, with a queue that says how each went. */
export function useImageBedUpload({ t, fetchImages, showToast }: {
	t: TFn;
	fetchImages: (p?: number) => Promise<void> | void;
	showToast: (msg: string, tone?: "status" | "alert") => void;
}) {
	const [uploading, setUploading] = useState(false);
	const [uploadForm, setUploadForm] = useState({ storageNodeId: "", relativePath: "", album: "" });
	const [uploadProgress, setUploadProgress] = useState<UploadProgress>(null);
	const uploadingRef = useRef(false);
	const fileInputRef = useRef<HTMLInputElement>(null);

	const handleUpload = useCallback(
		async (files: FileList | File[]) => {
			if (uploadingRef.current) return;
			const uploadItems = Array.from(files);
			if (uploadItems.length === 0) return;

			uploadingRef.current = true;
			setUploading(true);
			setUploadProgress({
				total: uploadItems.length,
				current: 0,
				success: 0,
				failure: 0,
				queue: uploadItems.map((file) => ({
					name: file.name,
					status: "pending",
					message: t("imageBedPage.queue.pending"),
				})),
			});

			let success = 0;
			let failure = 0;
			for (let index = 0; index < uploadItems.length; index++) {
				const file = uploadItems[index]!;
				setUploadProgress((prev) =>
					prev
						? {
								...prev,
								current: index + 1,
								queue: prev.queue.map((item, i) =>
									i === index
										? {
												...item,
												status: "uploading",
												message: t("imageBedPage.queue.uploadingItem", { current: index + 1, total: uploadItems.length }),
											}
										: item,
								),
							}
						: prev,
				);

				if (!file.type.startsWith("image/")) {
					failure++;
					setUploadProgress((prev) =>
						prev
							? {
									...prev,
									failure,
									queue: prev.queue.map((item, i) =>
										i === index
											? { ...item, status: "skipped", message: t("imageBedPage.queue.notImage") }
											: item,
									),
								}
							: prev,
					);
					continue;
				}
				if (file.size > 20 * 1024 * 1024) {
					failure++;
					setUploadProgress((prev) =>
						prev
							? {
									...prev,
									failure,
									queue: prev.queue.map((item, i) =>
										i === index
											? { ...item, status: "error", message: t("imageBedPage.queue.tooLarge") }
											: item,
									),
								}
							: prev,
					);
					continue;
				}

				const formData = new FormData();
				formData.append("file", file);
				// Upload album comes from the dedicated album field, NOT from the
				// search box. `search` is a substring query matched against
				// filename/relativePath/album (see /api/images/list), so reusing it
				// here filed uploads into an album literally named after whatever the
				// user last typed to *find* something — e.g. searching "cover" then
				// dropping files created an album called "cover".
				if (uploadForm.album.trim()) formData.append("album", uploadForm.album.trim());
				// The directory places the linked copy only: a directory typed before the node was set back to the
				// default has nothing to place.
				if (uploadForm.storageNodeId) {
					formData.append("storageNodeId", uploadForm.storageNodeId);
					if (uploadForm.relativePath) formData.append("relativePath", uploadForm.relativePath);
				}
				const setItemMessage = (message: string) =>
					setUploadProgress((prev) =>
						prev ? { ...prev, queue: prev.queue.map((item, i) => (i === index ? { ...item, message } : item)) } : prev,
					);
				try {
					// A 429 is answered before the server reads the picture, so nothing was stored and the same
					// upload can be sent again: wait as long as the server asked, then retry, instead of failing
					// every picture past the limit.
					await withRateLimitRetry(
						() => api.post("/api/images/upload", formData),
						{
							onWait: ({ delayMs }) =>
								setItemMessage(t("imageBedPage.queue.rateLimited", { seconds: Math.ceil(delayMs / 1000) })),
							onResume: () =>
								setItemMessage(t("imageBedPage.queue.uploadingItem", { current: index + 1, total: uploadItems.length })),
						},
					);
					success++;
					setUploadProgress((prev) =>
						prev
							? {
									...prev,
									success,
									queue: prev.queue.map((item, i) =>
										i === index
											? { ...item, status: "success", message: t("imageBedPage.queue.success") }
											: item,
									),
								}
							: prev,
					);
				} catch (error) {
					failure++;
					const errorMessage = getErrorMessage(error, t("imageBedPage.error.upload"));
					setUploadProgress((prev) =>
						prev
							? {
									...prev,
									failure,
									queue: prev.queue.map((item, i) =>
										i === index
											? {
													...item,
													status: "error",
													message: t("imageBedPage.queue.failedPrefix", { message: errorMessage }),
												}
											: item,
									),
								}
							: prev,
					);
				}
			}

			uploadingRef.current = false;
			setUploading(false);
			if (fileInputRef.current) fileInputRef.current.value = "";
			if (success > 0 && failure === 0) {
				showToast(t("imageBedPage.summary.successAll", { count: success }));
				void fetchImages(1);
			} else if (success > 0) {
				showToast(
					t("imageBedPage.summary.partial", { success, total: uploadItems.length, failure }),
					"alert",
				);
				void fetchImages(1);
			} else {
				showToast(
					t("imageBedPage.summary.allFailed", { failure, total: uploadItems.length }),
					"alert",
				);
			}
		},
		[fetchImages, uploadForm, showToast, t],
	);

	return { uploading, uploadForm, setUploadForm, uploadProgress, handleUpload, fileInputRef };
}
