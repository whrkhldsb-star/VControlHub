"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import {
	finishChunkedUpload,
	openChunkedUpload,
	sendUploadChunks,
	type ChunkedUploadProgress,
} from "@/components/upload/chunked-upload-transport";
import { api, ApiError } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import { DEFAULT_CHUNK_SIZE, type MediaUploadSessionView } from "@/lib/storage/upload-types";

export type { ChunkedUploadProgress } from "@/components/upload/chunked-upload-transport";
export const CHUNKED_THRESHOLD_BYTES = DEFAULT_CHUNK_SIZE;

export type ChunkedUploadStatus =
	| "idle"
	| "initialising"
	| "uploading"
	| "completing"
	| "success"
	| "error";

export interface ChunkedUploadResult {
	session: MediaUploadSessionView;
	image: { id: string; publicUrl: string };
}

export interface UseChunkedMediaUploadOptions {
	/** Storage node id (optional). */
	storageNodeId?: string;
	/** Relative target path on the storage node (optional). */
	relativePath?: string;
	/** Called every time a chunk ACKs. Useful for progress UI. */
	onProgress?: (progress: ChunkedUploadProgress) => void;
}

export interface ChunkedUploadState {
	status: ChunkedUploadStatus;
	progress: ChunkedUploadProgress | null;
	error: string | null;
}

export interface ChunkedUploaderApi extends ChunkedUploadState {
	upload: (file: File) => Promise<ChunkedUploadResult>;
	/** Abort in-flight chunk workers; next worker loop throws "cancelled". */
	cancel: () => void;
	reset: () => void;
}

export function useChunkedMediaUpload(
	options: UseChunkedMediaUploadOptions = {},
): ChunkedUploaderApi {
	const { storageNodeId, relativePath, onProgress } = options;
	const { t } = useI18n();
	const [state, setState] = useState<ChunkedUploadState>({
		status: "idle",
		progress: null,
		error: null,
	});
	const active = useRef<AbortController | null>(null);
	useEffect(() => () => { active.current?.abort(); active.current = null; }, []);
	/** Latest progress for complete/error paths — avoids stale React state closure. */
	const progressRef = useRef<ChunkedUploadProgress | null>(null);

	const emit = useCallback(
		(next: ChunkedUploadState) => {
			progressRef.current = next.progress;
			setState(next);
			if (next.progress && onProgress) onProgress(next.progress);
		},
		[onProgress],
	);

	const cancel = useCallback(() => {
		active.current?.abort();
	}, []);

	const reset = useCallback(() => {
		active.current?.abort();
		active.current = null;
		progressRef.current = null;
		setState({ status: "idle", progress: null, error: null });
	}, []);

	const upload = useCallback(
		async (file: File): Promise<ChunkedUploadResult> => {
			active.current?.abort();
			const controller = new AbortController();
			active.current = controller;
			const { signal } = controller;
			progressRef.current = null;
			try {
				emit({ status: "initialising", progress: null, error: null });
				const transfer = await openChunkedUpload({
					kind: "media", file, storageNodeId, relativePath, signal,
					messages: { unknown: t("storageUpload.unknown"), finalizing: t("storageUpload.finalizing") },
				});
				signal.throwIfAborted();
				const { session } = transfer;
				let complete: ChunkedUploadResult;
				if (session.status === "COMPLETED") {
					const id = session.resultImageId;
					if (!id) throw new ApiError(409, { code: "UPLOAD_OUTCOME_UNKNOWN", message: t("storageUpload.unknown") });
					complete = { session, image: { id, publicUrl: `/api/images/${encodeURIComponent(id)}/file` } };
				} else {
					await sendUploadChunks(transfer, (progress) => {
						// A cancelled PUT can still acknowledge bytes, but cannot update a newer upload.
						if (active.current === controller) emit({ status: "uploading", progress, error: null });
					});
					signal.throwIfAborted();
					emit({ status: "completing", progress: progressRef.current, error: null });
					complete = await api.post<ChunkedUploadResult>(
						`/api/images/upload/${encodeURIComponent(session.id)}/complete`, undefined, { signal },
					);
					signal.throwIfAborted();
				}
				emit({ status: "success", progress: finishChunkedUpload(transfer, complete.session), error: null });
				return complete;
			} catch (err) {
				// A later attempt reconciles the saved session, including a lost completion response.
				const error = signal.aborted ? new Error("cancelled") : err;
				if (active.current === controller) emit({
					status: "error",
					progress: progressRef.current,
					error: getErrorMessage(error, String(error)),
				});
				throw error;
			} finally {
				if (active.current === controller) active.current = null;
			}
		},
		[emit, relativePath, storageNodeId, t],
	);

	return { ...state, upload, cancel, reset };
}
