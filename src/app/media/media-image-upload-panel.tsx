"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";

import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";

import {
	CHUNKED_THRESHOLD_BYTES,
	useChunkedMediaUpload,
	type ChunkedUploadProgress,
} from "@/components/media/chunked-uploader";
import { withRateLimitRetry } from "@/components/storage/rate-limit-retry";

import { getErrorMessage } from "./media-item-helpers";
import { ActionButton } from "@/components/action-button";
import { getStorageDriverLabel } from "@/lib/i18n/domain-labels";
import { supportsLinkedStorageCopy } from "@/lib/storage/client";
import { Badge } from "@/components/ui-primitives";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";

type StorageNodeOption = {
	id: string;
	name: string;
	driver?: string;
	basePath?: string;
	serverName?: string | null;
};

type QueueItemMode = "single" | "chunked";

type ChunkedState = {
	progress: ChunkedUploadProgress | null;
};

type UploadQueueItem = {
	name: string;
	size: number;
	mode: QueueItemMode;
	status: "pending" | "uploading" | "success" | "error" | "skipped";
	message: string;
	chunked?: ChunkedState;
};

type UploadProgress = {
	total: number;
	current: number;
	success: number;
	failure: number;
	queue: UploadQueueItem[];
} | null;

function statusBadgeLabel(t: (k: string, vars?: Record<string, string | number>) => string, status: UploadQueueItem["status"]): string {
	if (status === "success") return t("mediaUploadPanel.statusSuccess");
	if (status === "error" || status === "skipped") return t("mediaUploadPanel.statusFailed");
	if (status === "uploading") return t("mediaUploadPanel.statusUploading");
	return t("mediaUploadPanel.statusPending");
}

function isImageMime(type: string): boolean {
	return type.startsWith("image/");
}

export function MediaImageUploadPanel({ canWriteStorage = true, canScan = true }: { canWriteStorage?: boolean; canScan?: boolean }) {
	const { t } = useI18n();
	const router = useRouter();
	const fileInputRef = useRef<HTMLInputElement>(null);
	const [nodes, setNodes] = useState<StorageNodeOption[]>([]);
	const [nodesLoaded, setNodesLoaded] = useState(false);
	const [nextCursor, setNextCursor] = useState<string>();
	const [loadingNodes, setLoadingNodes] = useState(false);
	const [storageNodeId, setStorageNodeId] = useState("");
	const [targetPath, setTargetPath] = useState("image-bed");
	const [uploading, setUploading] = useState(false);
	const [progress, setProgress] = useState<UploadProgress>(null);
	const [message, setMessage] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	const chunked = useChunkedMediaUpload({
		...(storageNodeId ? { storageNodeId, relativePath: targetPath.trim() } : {}),
		onProgress: (next) => {
			// Only the actively uploading chunked row should receive progress.
			// Mapping onto every mode==='chunked' item rewrites completed rows
			// when a multi-file queue has ≥2 large files.
			setProgress((prev) =>
				prev
					? {
							...prev,
							queue: prev.queue.map((item) =>
								item.mode === "chunked" && item.status === "uploading"
									? { ...item, chunked: { progress: next } }
									: item,
							),
						}
					: prev,
			);
		},
	});

	async function loadNodes(cursor?: string) {
		setLoadingNodes(true);
		setError(null);
		try {
			const data = await api.get<{ nodes?: StorageNodeOption[]; nextCursor?: string }>(`/api/storage/nodes?operation=write${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
			// Image uploads keep their storage copy on LOCAL/SFTP only: a WebDAV or File Agent node (pre-selected
			// when it was the first one) made every upload fail, a chunked one only after all of its chunks.
			const next = (data.nodes ?? []).filter((node) => !node.driver || supportsLinkedStorageCopy(node.driver));
			setNodes(previous => cursor ? [...previous, ...next.filter(node => !previous.some(item => item.id === node.id))] : next);
			setNextCursor(data.nextCursor);
			setNodesLoaded(true);
			if (!cursor) setStorageNodeId(current => next.some(node => node.id === current) ? current : "");
			if (!cursor && next.length === 0 && !data.nextCursor) setMessage(t("mediaUploadPanel.errorNoNodes"));
		} catch (loadError) {
			setError(getErrorMessage(loadError, t("mediaUploadPanel.errorLoadNodes")));
		} finally {
			setLoadingNodes(false);
		}
	}

	async function uploadChunked(file: File, queueIndex: number): Promise<void> {
		await chunked.upload(file);
		// Mirror server result into queue state. The onProgress handler keeps
		// the per-file progress fresh; here we flip the row's status to
		// "success" once the complete call resolves.
		setProgress((prev) =>
			prev
				? {
						...prev,
						success: prev.success + 1,
						queue: prev.queue.map((item, i) =>
							i === queueIndex
								? {
										...item,
										status: "success",
										message: t("mediaUploadPanel.itemSuccess"),
									}
								: item,
						),
					}
				: prev,
		);
	}

	async function uploadFiles(files: FileList | File[]) {
		const uploadItems = Array.from(files);
		if (uploadItems.length === 0 || uploading) return;
		setUploading(true);
		setMessage(null);
		setError(null);
		setProgress({
			total: uploadItems.length,
			current: 0,
			success: 0,
			failure: 0,
			queue: uploadItems.map((file) => {
				const mode: QueueItemMode = file.size >= CHUNKED_THRESHOLD_BYTES ? "chunked" : "single";
				return {
					name: file.name,
					size: file.size,
					mode,
					status: "pending",
					message: t("mediaUploadPanel.itemPending"),
				};
			}),
		});

		let success = 0;
		let failure = 0;
		for (let index = 0; index < uploadItems.length; index++) {
			const file = uploadItems[index]!;
			const itemUploadingMsg = t("mediaUploadPanel.itemUploading", { current: index + 1, total: uploadItems.length });
			setProgress((prev) => prev ? {
				...prev,
				current: index + 1,
				queue: prev.queue.map((item, i) => i === index ? { ...item, status: "uploading", message: itemUploadingMsg } : item),
			} : prev);

			if (!isImageMime(file.type)) {
				failure++;
				setProgress((prev) => prev ? {
					...prev,
					failure,
					queue: prev.queue.map((item, i) => i === index ? { ...item, status: "skipped", message: t("mediaUploadPanel.itemSkipped") } : item),
				} : prev);
				continue;
			}

			if (file.size >= CHUNKED_THRESHOLD_BYTES) {
				// Mark the queue row as chunked so the progress UI shows the badge.
				setProgress((prev) => prev ? {
					...prev,
					queue: prev.queue.map((item, i) => i === index ? { ...item, mode: "chunked", chunked: { progress: null } } : item),
				} : prev);
				try {
					await uploadChunked(file, index);
					success++;
				} catch (uploadError) {
					failure++;
					const uploadMessage = getErrorMessage(uploadError, t("common.requestFailed"));
					const itemErrorMsg = t("mediaUploadPanel.itemError", { message: uploadMessage });
					setProgress((prev) => prev ? {
						...prev,
						failure,
						queue: prev.queue.map((item, i) => i === index ? { ...item, status: "error", message: itemErrorMsg } : item),
					} : prev);
				}
				continue;
			}

			const formData = new FormData();
			formData.append("file", file);
			if (storageNodeId) {
				formData.append("storageNodeId", storageNodeId);
				formData.append("relativePath", targetPath.trim());
			}
			try {
				await withRateLimitRetry(() => api.post("/api/images/upload", formData));
				success++;
				setProgress((prev) => prev ? {
					...prev,
					success,
					queue: prev.queue.map((item, i) => i === index ? { ...item, status: "success", message: t("mediaUploadPanel.itemSuccess") } : item),
				} : prev);
			} catch (uploadError) {
				failure++;
				const uploadMessage = getErrorMessage(uploadError, t("mediaUploadPanel.errorUpload"));
				const itemErrorMsg = t("mediaUploadPanel.itemError", { message: uploadMessage });
				setProgress((prev) => prev ? {
					...prev,
					failure,
					queue: prev.queue.map((item, i) => i === index ? { ...item, status: "error", message: itemErrorMsg } : item),
				} : prev);
			}
		}
		setUploading(false);
		if (fileInputRef.current) fileInputRef.current.value = "";
		if (success > 0) {
			const summary = failure > 0 ? t("mediaUploadPanel.summarySuccessWithFailures", { success, failure }) : t("mediaUploadPanel.summarySuccess", { success });
			setMessage(summary + " " + t(storageNodeId && canScan ? "mediaUploadPanel.scanHint" : "mediaUploadPanel.libraryHint"));
			// Media page is RSC-fed; refresh so newly uploaded images appear without a full reload.
			router.refresh();
		} else {
			setError(t("mediaUploadPanel.summaryFailed", { failure, total: uploadItems.length }));
		}
	}

	return (
		<section data-inset className="p-4">
			<div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
				<div>
					<h3 className="ui-title-group">{t("mediaUploadPanel.heading")}</h3>
					<p className="mt-0.5 text-xs text-[var(--text-muted)]">{t("mediaUploadPanel.subheading")}</p>
				</div>
				<div className="flex flex-wrap items-center gap-2 text-xs">
					{canWriteStorage && <>
					{nextCursor && <ActionButton size="sm" variant="secondary" onClick={() => void loadNodes(nextCursor)} disabled={loadingNodes}>{t("mediaUploadPanel.moreNodes")}</ActionButton>}
					<ActionButton size="sm" variant="secondary" onClick={() => void loadNodes()} disabled={loadingNodes}>
						{loadingNodes ? t("mediaUploadPanel.loadingNodes") : nodesLoaded ? t("mediaUploadPanel.refreshNodes") : t("mediaUploadPanel.loadNodes")}
					</ActionButton>
					</>}
					<ActionButton variant="success-solid" onClick={() => fileInputRef.current?.click()} disabled={uploading}>
						{uploading ? t("mediaUploadPanel.uploading") : t("mediaUploadPanel.chooseFiles")}
					</ActionButton>
				</div>
			</div>

			{canWriteStorage && <div className="mt-3 grid gap-2 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
				<div className="text-xs text-[var(--text-secondary)]">
					<label htmlFor="media-image-storage-node" className="block">{t("mediaUploadPanel.storageNodeLabel")}</label>
					<select id="media-image-storage-node" value={storageNodeId} onChange={(e) => setStorageNodeId(e.target.value)} onFocus={() => { if (!nodesLoaded && !loadingNodes) void loadNodes(); }} className={cn(UI_INPUT, "mt-1 w-full text-sm")}>
						<option value="">{t("mediaUploadPanel.defaultStorage")}</option>
						{nodes.map((node) => (
							<option key={node.id} value={node.id}>{node.name}{node.driver ? ` · ${getStorageDriverLabel(t, node.driver)}` : ""}{node.serverName ? ` · ${node.serverName}` : ""}</option>
						))}
					</select>
				</div>
				{storageNodeId && <div className="text-xs text-[var(--text-secondary)]">
					<label htmlFor="media-image-target-path" className="block">{t("mediaUploadPanel.targetPathLabel")}</label>
					<input id="media-image-target-path" value={targetPath} onChange={(e) => setTargetPath(e.target.value)} placeholder={t("mediaUploadPanel.targetPathPlaceholder")} className={cn(UI_INPUT, "mt-1 w-full text-sm")} />
				</div>}
			</div>}

			{!storageNodeId && <p className="mt-2 text-sm text-[var(--text-secondary)]">{t("mediaUploadPanel.defaultDestination")}</p>}
			<p className="mt-2 text-xs text-[var(--text-muted)]">{t("mediaUploadPanel.chunkedSizeHint")}</p>

			<input ref={fileInputRef} type="file" accept="image/*" multiple className="hidden" onChange={(e) => e.target.files && void uploadFiles(e.target.files)} />

			{progress ? (
				<div data-inset="" role="status" aria-label={t("mediaUploadPanel.progressAria")} className="mt-3 border-[var(--success-border)] dark:border-[var(--success-border)] p-3 text-xs text-[var(--text-secondary)]">
					<div className="flex justify-between gap-3">
						<span>{uploading
							? t("mediaUploadPanel.progressCurrent", { current: progress.current, total: progress.total })
							: t("mediaUploadPanel.progressDone", { success: progress.success, total: progress.total })}
						</span>
						<span>{t("mediaUploadPanel.progressStats", { success: progress.success, failure: progress.failure })}</span>
					</div>
					<div className="mt-2 space-y-1">
						{progress.queue.map((item, index) => {
							const isChunked = item.mode === "chunked";
							const chunkedProgress = isChunked ? item.chunked?.progress : null;
							const showChunkedDetail = isChunked && chunkedProgress && (item.status === "uploading" || item.status === "pending");
							return (
								<div key={`${item.name}-${index}`} className="flex flex-wrap items-center justify-between gap-2">
									<span className="truncate">{item.name} · {showChunkedDetail
										? t("mediaUploadPanel.chunkedProgress", { current: chunkedProgress.receivedChunks.length, total: chunkedProgress.totalChunks, pct: chunkedProgress.percent })
										: item.message}
										{isChunked ? <Badge tone="success" className="ml-2 inline-block">{t("mediaUploadPanel.chunkedBadge")}</Badge> : null}
									</span>
									<span>{statusBadgeLabel(t, item.status)}</span>
								</div>
							);
						})}
					</div>
					{chunked.progress && chunked.progress.resumed && chunked.progress.skipped > 0 ? (
						<p className="mt-2 text-xs text-[var(--text-muted)]">{t("mediaUploadPanel.chunkedResumeNotice", { skipped: chunked.progress.skipped })}</p>
					) : null}
				</div>
			) : null}
			{message ? <p role="status" className="mt-2 text-xs text-[var(--success)]">{message}</p> : null}
			{error ? <p role="alert" className="mt-2 text-xs text-[var(--danger)]">{error}</p> : null}
		</section>
	);
}
