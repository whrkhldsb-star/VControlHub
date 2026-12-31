"use client";

import { abortableDelay, RATE_LIMIT_MAX_RETRIES } from "@/components/storage/rate-limit-retry";
import { api, ApiError, type DraftIdentity } from "@/lib/http/api-client";
import { readRefusal } from "@/lib/http/error-message";
import { mediaUploadResumeKey, uploadContentFingerprint } from "@/lib/upload/content-fingerprint";
import type { MediaUploadSessionView } from "@/lib/storage/client";

const MAX_CONCURRENT_CHUNKS = 5;
const COMPLETE_BUSY_RETRIES = 6;

export type ChunkedUploadProgress = {
  totalChunks: number;
  receivedChunks: number[];
  bytesUploaded: number;
  totalBytes: number;
  percent: number;
  resumed: boolean;
  skipped: number;
};

export type StorageUploadTarget = {
  file: File;
  storageNodeId: string;
  relativePath: string;
  signal?: AbortSignal;
  scope?: string;
  identity?: DraftIdentity;
  refuseExisting?: boolean;
  quickShare?: boolean;
  retryUnknown?: boolean;
};

type UploadTarget = ({ kind: "storage" } & StorageUploadTarget) | {
  kind: "media";
  file: File;
  storageNodeId?: string;
  relativePath?: string;
  signal?: AbortSignal;
  messages: { unknown: string; finalizing: string };
};

type Upload = {
  target: UploadTarget;
  key: string;
  session: MediaUploadSessionView;
  resumed: boolean;
};

/** What the browser keeps of an unfinished upload, under a key made of the account's scope and the file's content. */
export type SavedUploadSession = {
  sessionId: string;
  filename: string;
  size: number;
  lastModified: number;
  storageNodeId?: string;
  relativePath?: string;
  refuseExisting?: boolean;
  /** Display a separate "resume and share" choice. Only the user's next click can publish. */
  quickShare?: boolean;
};

export const STORAGE_UPLOAD_KEY = "vcStorageUploadSession:";

// Preserve both on-disk key formats, including the storage queue's account/customer scope.
async function resumeKey(target: UploadTarget) {
  const { file, storageNodeId, relativePath, signal } = target;
  if (target.kind === "media") return mediaUploadResumeKey(file, storageNodeId, relativePath, signal);
  const scope = JSON.stringify([target.scope ?? "", await uploadContentFingerprint(file, signal)]);
  return `${STORAGE_UPLOAD_KEY}${scope}:${storageNodeId}:${relativePath}:${file.name}:${file.size}:${file.lastModified}`;
}

function readSession(key: string, target: UploadTarget): SavedUploadSession | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const saved = JSON.parse(raw) as SavedUploadSession;
    const { file } = target;
    if (!saved.sessionId || saved.filename !== file.name || saved.size !== file.size ||
        saved.lastModified !== file.lastModified) return null;
    if (target.kind === "storage" &&
        (saved.storageNodeId !== target.storageNodeId || saved.relativePath !== target.relativePath)) return null;
    return saved;
  } catch {
    return null;
  }
}

function saveSession({ key, target, session }: Upload) {
  const { file, storageNodeId, relativePath } = target;
  const saved: SavedUploadSession = {
    sessionId: session.id, filename: file.name, size: file.size, lastModified: file.lastModified,
    storageNodeId, relativePath,
    refuseExisting: target.kind === "storage" ? target.refuseExisting ?? false : undefined,
    quickShare: target.kind === "storage" && target.quickShare ? true : undefined,
  };
  try {
    window.localStorage.setItem(key, JSON.stringify(saved));
  } catch {
    // Uploads still work when storage is unavailable or full.
  }
}

function forgetSession(key: string, target: UploadTarget, sessionId: string) {
  // A new attempt or another tab may already own this key.
  if (readSession(key, target)?.sessionId !== sessionId) return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    // The next lookup will reconcile with the server.
  }
}

export const uploadSessionUrl = (id: string) => `/api/images/upload/${encodeURIComponent(id)}`;

export async function cancelSavedUpload(target: StorageUploadTarget) {
  const destination = { ...target, kind: "storage" } as const;
  const key = await resumeKey(destination);
  const saved = readSession(key, destination);
  if (!saved) return;
  try {
    await api.delete(uploadSessionUrl(saved.sessionId), target.identity);
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 404)) throw error;
  }
  forgetSession(key, destination, saved.sessionId);
}

function canResume(target: UploadTarget, saved: SavedUploadSession, session: MediaUploadSessionView) {
  if (target.kind === "storage") {
    if (session.status === "FINALIZING") {
      throw new ApiError(409, { code: "UPLOAD_FINALIZATION_BUSY", message: "storageUpload.finalizing" });
    }
    // Only an explicit retry may detach a failed journal. Its evidence stays on the server.
    if (session.recoveryRequired && session.status !== "COMPLETED" &&
        !(target.retryUnknown && session.status === "FAILED")) {
      throw new ApiError(409, { code: "UPLOAD_OUTCOME_UNKNOWN", message: "storageUpload.unknown" });
    }
    if (session.status !== "COMPLETED" && Boolean(saved.refuseExisting) !== Boolean(target.refuseExisting)) return false;
  } else {
    if (session.recoveryRequired) throw new ApiError(409, { code: "UPLOAD_OUTCOME_UNKNOWN", message: target.messages.unknown });
    if (session.status === "FINALIZING") throw new ApiError(409, { code: "CONFLICT", message: target.messages.finalizing });
  }
  return (session.status === "PENDING" || session.status === "UPLOADING" || session.status === "COMPLETED") &&
    session.totalSize === target.file.size && session.storageNodeId === (target.storageNodeId ?? null) &&
    session.relativePath === (target.relativePath ?? null);
}

export async function openChunkedUpload(target: UploadTarget): Promise<Upload> {
  const { file, storageNodeId, relativePath, signal } = target;
  const key = await resumeKey(target);
  signal?.throwIfAborted();
  const saved = readSession(key, target);
  if (saved) {
    try {
      const { session } = await api.get<{ session: MediaUploadSessionView }>(uploadSessionUrl(saved.sessionId), { signal });
      signal?.throwIfAborted();
      if (canResume(target, saved, session)) {
        const upload = { key, target, session, resumed: true };
        if (target.kind === "storage" && Boolean(saved.quickShare) !== Boolean(target.quickShare)) saveSession(upload);
        return upload;
      }
    } catch (error) {
      // A lost response can hide a successful commit. Only a confirmed 404 permits re-init on lookup failure.
      signal?.throwIfAborted();
      if (!(error instanceof ApiError && error.status === 404)) throw error;
    }
  }

  // Persist the storage session even when pause races init, so cancellation can still remove it.
  const storage = target.kind === "storage";
  const { session } = await api.post<{ session: MediaUploadSessionView }>(
    storage ? "/api/storage/upload/init" : "/api/images/upload/init",
    {
      filename: file.name,
      mimeType: file.type || "application/octet-stream",
      totalSize: file.size,
      storageNodeId: storage ? storageNodeId : storageNodeId || undefined,
      relativePath: storage ? relativePath : relativePath || undefined,
      refuseExisting: storage ? target.refuseExisting ?? false : undefined,
    },
    storage ? target.identity : { signal },
  );
  if (!storage) signal?.throwIfAborted();
  const upload = { key, target, session, resumed: false };
  saveSession(upload);
  return upload;
}

function chunkProgress({ session, resumed, target }: Upload, received: Iterable<number>, completed = false): ChunkedUploadProgress {
  const { totalChunks, chunkSize } = session;
  const totalBytes = target.file.size;
  const receivedChunks = [...received].sort((a, b) => a - b);
  const bytesUploaded = completed ? totalBytes : receivedChunks.reduce(
    (bytes, index) => bytes + Math.min(chunkSize, Math.max(0, totalBytes - index * chunkSize)), 0,
  );
  return {
    totalChunks, receivedChunks, bytesUploaded, totalBytes,
    percent: completed ? 100 : Math.min(100, Math.round(100 * bytesUploaded / Math.max(1, totalBytes))),
    resumed, skipped: resumed ? session.receivedChunks.length : 0,
  };
}

export function finishChunkedUpload(upload: Upload, completed: MediaUploadSessionView) {
  forgetSession(upload.key, upload.target, upload.session.id);
  return chunkProgress(upload, completed.receivedChunks, true);
}

function chunkRetryDelay(header: string | null) {
  const seconds = header && /^\d+$/.test(header) ? Number(header) : NaN;
  const date = header ? Date.parse(header) : NaN;
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Number.isFinite(date) ? date - Date.now() : 60_000;
  return Math.min(120_000, Math.max(1_000, delay));
}

async function putChunk(upload: Upload, index: number, buffer: ArrayBuffer, retrySignal: AbortSignal) {
  const url = `${uploadSessionUrl(upload.session.id)}/chunk?index=${index}&size=${buffer.byteLength}`;
  for (let attempt = 0; ; attempt++) {
    retrySignal.throwIfAborted();
    const response = await api.put<Response>(url, buffer, {
      ...(upload.target.kind === "storage" ? upload.target.identity : undefined),
      raw: true,
      headers: { "Content-Type": "application/octet-stream" },
      signal: upload.target.signal,
    });
    if (response.status === 429 && attempt < RATE_LIMIT_MAX_RETRIES) {
      await abortableDelay(chunkRetryDelay(response.headers.get("retry-after")), retrySignal);
      continue;
    }
    if (!response.ok) throw new Error(await readRefusal(response) || `HTTP ${response.status}`);
    const { session } = await response.json() as { session: MediaUploadSessionView };
    return session.receivedChunks;
  }
}

export async function sendUploadChunks(upload: Upload, onProgress?: (progress: ChunkedUploadProgress) => void) {
  const { file, signal } = upload.target;
  const { chunkSize, totalChunks, receivedChunks } = upload.session;
  signal?.throwIfAborted();
  const received = new Set(receivedChunks);
  onProgress?.(chunkProgress(upload, received));

  // Stop scheduling and interrupt retry waits on failure, but drain outstanding PUTs for their ACKs.
  const failure = new AbortController();
  const retrySignal = signal ? AbortSignal.any([signal, failure.signal]) : failure.signal;
  let cursor = 0;
  async function worker() {
    try {
      while (cursor < totalChunks) {
        retrySignal.throwIfAborted();
        const index = cursor++;
        if (received.has(index)) continue;
        const start = index * chunkSize;
        const buffer = await file.slice(start, start + chunkSize).arrayBuffer();
        const acknowledged = await putChunk(upload, index, buffer, retrySignal);
        // A slower request can carry an older view. Never lose a sibling's acknowledgements.
        for (const chunk of acknowledged) received.add(chunk);
        onProgress?.(chunkProgress(upload, received));
      }
    } catch (error) {
      failure.abort(error);
      throw error;
    }
  }

  const count = Math.min(MAX_CONCURRENT_CHUNKS, totalChunks - received.size);
  await Promise.allSettled(Array.from({ length: count }, worker));
  failure.signal.throwIfAborted();
  signal?.throwIfAborted();
}

/** A busy finalizer is the only confirmation that a storage completion can safely be repeated. */
export async function withFinalizationRetry<T>(send: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send();
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 409 ||
          error.code !== "UPLOAD_FINALIZATION_BUSY" || attempt >= COMPLETE_BUSY_RETRIES) throw error;
      await abortableDelay(Math.min(8_000, 1_000 * 2 ** attempt), signal);
    }
  }
}
