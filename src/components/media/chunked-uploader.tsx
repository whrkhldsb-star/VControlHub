/**
 * TR-009 55c: client-side chunked media uploader hook.
 *
 * Splits a File into 5 MiB chunks and drives the three new endpoints:
 *   POST /api/images/upload/init           — open a session
 *   PUT  /api/images/upload/[id]/chunk     — append one chunk
 *   POST /api/images/upload/[id]/complete  — assemble + finalize
 *
 * Resume: if the server already has some chunks (server returns them in
 * `session.receivedChunks`), we skip those indices on retry. localStorage
 * holds `{ sessionId, fileFingerprint }` per filename so a page refresh
 * can detect "this file's session is still on the server" and resume.
 *
 * This hook is intentionally pure (no JSX) so it can be unit-tested
 * without rendering. The panel composes the hook to render the progress
 * UI.
 */
"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { useI18n } from "@/lib/i18n/use-locale";
import { ApiError } from "@/lib/http/api-client-error";
import { csrfFetch } from "@/lib/auth/csrf-client";
import {
	DEFAULT_CHUNK_SIZE,
	type MediaUploadSessionView,
} from "@/lib/upload/types";
import { getErrorMessage } from "@/lib/http/error-message";

/** Files ≥ this threshold route through the chunked pipeline. */
export const CHUNKED_THRESHOLD_BYTES = DEFAULT_CHUNK_SIZE;

/** Concurrency cap for parallel chunk PUTs within a single file. */
const MAX_CONCURRENT_CHUNKS = 5;

export type ChunkedUploadStatus =
	| "idle"
	| "initialising"
	| "uploading"
	| "completing"
	| "success"
	| "error";

export interface ChunkedUploadProgress {
	/** Total chunks planned for this file. */
	totalChunks: number;
	/** Indices the server has confirmed (sorted ascending). */
	receivedChunks: number[];
	/** Bytes that have been ACKed (sum of received chunk sizes). */
	bytesUploaded: number;
	/** Total file size in bytes. */
	totalBytes: number;
	/** 0-100 integer percent of bytes uploaded. */
	percent: number;
	/** True if we resumed from a previous session. */
	resumed: boolean;
	/** Number of chunks skipped because the server already had them. */
	skipped: number;
}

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

const STORAGE_PREFIX = "vcMediaUploadSession:";

interface PersistedSession {
	sessionId: string;
	filename: string;
	size: number;
	lastChunkSize: number;
	lastModified: number;
}

function storageKey(filename: string, size: number, lastModified: number): string {
	// fingerprint = filename + size + mtime — survives across reloads as long
	// as the user picks the same file again.
	return `${STORAGE_PREFIX}${filename}:${size}:${lastModified}`;
}

function loadPersistedSession(file: File): PersistedSession | null {
	if (typeof window === "undefined") return null;
	try {
		const raw = window.localStorage.getItem(storageKey(file.name, file.size, file.lastModified));
		if (!raw) return null;
		const parsed = JSON.parse(raw) as PersistedSession;
		if (parsed.filename !== file.name || parsed.size !== file.size) return null;
		return parsed;
	} catch {
		return null;
	}
}

function savePersistedSession(file: File, session: PersistedSession): void {
	if (typeof window === "undefined") return;
	try {
		window.localStorage.setItem(storageKey(file.name, file.size, file.lastModified), JSON.stringify(session));
	} catch {
		// best-effort; quota or privacy mode — non-fatal
	}
}

function clearPersistedSession(file: File): void {
	if (typeof window === "undefined") return;
	try {
		window.localStorage.removeItem(storageKey(file.name, file.size, file.lastModified));
	} catch {
		// ignore
	}
}

/**
 * PUT a single chunk using raw fetch (csrfFetch is JSON-only). Throws on
 * non-2xx with the server error message extracted.
 */
async function putChunk(
	sessionId: string,
	index: number,
	size: number,
	buffer: ArrayBuffer,
	signal: AbortSignal,
): Promise<MediaUploadSessionView> {
	const resp = await csrfFetch<Response>(
		`/api/images/upload/${encodeURIComponent(sessionId)}/chunk?index=${index}&size=${size}`,
		{
			method: "PUT",
			raw: true,
			headers: {
				"Content-Type": "application/octet-stream",
			},
			body: buffer,
			signal,
		},
	);
	if (!resp.ok) {
		let message = `HTTP ${resp.status}`;
		try {
			const body = (await resp.json()) as { error?: string; message?: string };
			message = body.error || body.message || message;
		} catch {
			// ignore
		}
		throw new Error(message);
	}
	const data = (await resp.json()) as { session: MediaUploadSessionView };
	return data.session;
}

/**
 * Initialise (or re-use) a MediaUploadSession. If a persisted session
 * exists for this fingerprint, GET it first; if the server still has it
 * and it's in PENDING/UPLOADING, we resume by appending only the missing
 * chunks.
 */
async function initOrResumeSession(
	file: File,
	storageNodeId: string | undefined,
	relativePath: string | undefined,
	copy: { unknown: string; finalizing: string },
	signal: AbortSignal,
): Promise<{ session: MediaUploadSessionView; resumed: boolean; skipped: number }> {
	const persisted = loadPersistedSession(file);
	if (persisted?.sessionId) {
		try {
			const view = await csrfFetch<{ session: MediaUploadSessionView | null }>(
				`/api/images/upload/${encodeURIComponent(persisted.sessionId)}`,
				{ signal },
			);
			const existing = view.session;
			signal.throwIfAborted();
			if (existing?.recoveryRequired) throw new ApiError(409, { code: "UPLOAD_OUTCOME_UNKNOWN", message: copy.unknown });
			if (existing?.status === "FINALIZING") throw new ApiError(409, { code: "CONFLICT", message: copy.finalizing });
			if (
				existing &&
				(existing.status === "PENDING" || existing.status === "UPLOADING" || existing.status === "COMPLETED") &&
				existing.storageNodeId === (storageNodeId ?? null) && existing.relativePath === (relativePath ?? null) &&
				existing.totalSize === Number(file.size)
			) {
				return { session: existing, resumed: true, skipped: existing.receivedChunks.length };
			}
		} catch (error) {
			// A lost response may hide success. Only a confirmed 404 permits re-init.
			if (!(error instanceof ApiError && error.status === 404)) throw error;
		}
		clearPersistedSession(file);
	}
	const initBody: Record<string, unknown> = {
		filename: file.name,
		mimeType: file.type || "application/octet-stream",
		totalSize: file.size,
	};
	if (storageNodeId) initBody.storageNodeId = storageNodeId;
	if (relativePath) initBody.relativePath = relativePath;
	const init = await csrfFetch<{ session: MediaUploadSessionView }>("/api/images/upload/init", {
		method: "POST",
		body: JSON.stringify(initBody),
		signal,
	});
	signal.throwIfAborted();
	savePersistedSession(file, {
		sessionId: init.session.id,
		filename: file.name,
		size: file.size,
		lastChunkSize: init.session.chunkSize,
		lastModified: file.lastModified,
	});
	return { session: init.session, resumed: false, skipped: 0 };
}

function computePercent(received: number[], chunkSize: number, totalBytes: number): number {
	if (totalBytes <= 0) return 0;
	const bytes = received.reduce((acc, idx) => {
		const start = idx * chunkSize;
		const end = Math.min(start + chunkSize, totalBytes);
		return acc + Math.max(0, end - start);
	}, 0);
	return Math.min(100, Math.round((bytes / totalBytes) * 100));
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
				const { session, resumed, skipped } = await initOrResumeSession(
					file,
					storageNodeId,
					relativePath,
					{ unknown: t("storageUpload.unknown"), finalizing: t("storageUpload.finalizing") },
					signal,
				);
				signal.throwIfAborted();

				const totalChunks = session.totalChunks;
				const chunkSize = session.chunkSize;
				const totalBytes = Number(session.totalSize);
				if (session.status === "COMPLETED") {
					if (!session.resultImageId) throw new ApiError(409, { code: "UPLOAD_OUTCOME_UNKNOWN", message: t("storageUpload.unknown") });
					clearPersistedSession(file);
					emit({ status: "success", progress: { totalChunks, receivedChunks: session.receivedChunks, bytesUploaded: totalBytes, totalBytes, percent: 100, resumed, skipped }, error: null });
					return { session, image: { id: session.resultImageId, publicUrl: `/api/images/${encodeURIComponent(session.resultImageId)}/file` } };
				}


				// Initialise progress state with whatever the server already has.
				emit({
					status: "uploading",
					progress: {
						totalChunks,
						receivedChunks: [...session.receivedChunks],
						bytesUploaded: computePercent(
							session.receivedChunks,
							chunkSize,
							totalBytes,
						) > 0
							? session.receivedChunks.reduce(
									(acc, idx) => acc + Math.min(chunkSize, Math.max(0, totalBytes - idx * chunkSize)),
									0,
								)
							: 0,
						totalBytes,
						percent: computePercent(session.receivedChunks, chunkSize, totalBytes),
						resumed,
						skipped,
					},
					error: null,
				});

				const receivedSet = new Set(session.receivedChunks);
				const todo: number[] = [];
				for (let i = 0; i < totalChunks; i++) {
					if (!receivedSet.has(i)) todo.push(i);
				}

				// Worker pool: up to MAX_CONCURRENT_CHUNKS PUTs in flight at once.
				let cursor = 0;
				let failed = false;
				const updateProgress = (view: MediaUploadSessionView) => {
					// Parallel responses can arrive with older server snapshots.
					for (const index of view.receivedChunks) receivedSet.add(index);
					const received = [...receivedSet].sort((a, b) => a - b);
					const bytes = received.reduce(
						(acc, idx) => acc + Math.min(chunkSize, Math.max(0, totalBytes - idx * chunkSize)),
						0,
					);
					emit({
						status: "uploading",
						progress: {
							totalChunks,
							receivedChunks: [...received],
							bytesUploaded: bytes,
							totalBytes,
							percent: Math.min(100, Math.round((bytes / totalBytes) * 100)),
							resumed,
							skipped,
						},
						error: null,
					});
				};

				const runWorker = async (): Promise<void> => {
					try {
						while (!failed && cursor < todo.length) {
							signal.throwIfAborted();
							const idx = todo[cursor++]!;
							const start = idx * chunkSize;
							const end = Math.min(start + chunkSize, file.size);
							const slice = file.slice(start, end);
							const buf = await slice.arrayBuffer();
							if (failed) return;
							signal.throwIfAborted();
							const view = await putChunk(session.id, idx, buf.byteLength, buf, signal);
							// The server accepted this chunk, so it counts even after a cancel
							// or a sibling failure. The error state is emitted only after every
							// worker settles, so this cannot overwrite it.
							if (active.current === controller) updateProgress(view);
						}
					} catch (error) {
						failed = true;
						throw error;
					}
				};

				const workerCount = Math.min(MAX_CONCURRENT_CHUNKS, todo.length);
				const workers: Promise<void>[] = [];
				for (let w = 0; w < workerCount; w++) workers.push(runWorker());
				// Keep retry unavailable until every old worker has settled. Otherwise
				// a late response can overwrite the next attempt's progress or error.
				const outcomes = await Promise.allSettled(workers);
				const failure = outcomes.find((outcome) => outcome.status === "rejected");
				if (failure?.status === "rejected") throw failure.reason;

				signal.throwIfAborted();

				emit({ status: "completing", progress: progressRef.current, error: null });
				const complete = await csrfFetch<{
					session: MediaUploadSessionView;
					image: { id: string; publicUrl: string };
				}>(`/api/images/upload/${encodeURIComponent(session.id)}/complete`, {
					method: "POST",
					signal,
				});
				signal.throwIfAborted();
				clearPersistedSession(file);
				emit({
					status: "success",
					progress: {
						totalChunks,
						receivedChunks: complete.session.receivedChunks,
						bytesUploaded: totalBytes,
						totalBytes,
						percent: 100,
						resumed,
						skipped,
					},
					error: null,
				});
				return complete;
			} catch (err) {
				// Keep localStorage session fingerprint on transient failures so
				// the next upload of the same file can resume server-side chunks.
				// Only clear on success (above) or when init intentionally discards
				// an unusable persisted session.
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
