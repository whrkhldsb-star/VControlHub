"use client";

import { api, type DraftIdentity } from "@/lib/http/api-client";
import { DEFAULT_CHUNK_SIZE, type MediaUploadSessionView } from "@/lib/storage/client";
import { whileSendingUpload } from "@/components/upload/interrupted-uploads";
import {
  cancelSavedUpload,
  finishChunkedUpload,
  openChunkedUpload,
  sendUploadChunks,
  withFinalizationRetry,
  type ChunkedUploadProgress,
  type StorageUploadTarget,
} from "@/components/upload/chunked-upload-transport";

export const STORAGE_CHUNKED_THRESHOLD_BYTES = DEFAULT_CHUNK_SIZE;
export type StorageChunkedProgress = ChunkedUploadProgress;

export type StorageChunkedResult = {
  session: MediaUploadSessionView;
  relativePath: string;
  size: number;
  storageNodeId: string;
};

export async function cancelStorageFileUpload(
  file: File,
  storageNodeId: string,
  relativePath: string,
  scope = "",
  identity?: DraftIdentity,
) {
  await cancelSavedUpload({ file, storageNodeId, relativePath, scope, identity });
}

export async function uploadStorageFileChunked(params: StorageUploadTarget & {
  onProgress?: (progress: StorageChunkedProgress) => void;
  onFinalizing?: () => void;
}): Promise<StorageChunkedResult> {
  const { file, storageNodeId, relativePath, signal, onProgress, onFinalizing } = params;
  const upload = await openChunkedUpload({ ...params, kind: "storage" });
  const { session } = upload;
  if (session.status === "COMPLETED") {
    finishChunkedUpload(upload, session);
    return { session, relativePath, size: file.size, storageNodeId };
  }

  return whileSendingUpload(session.id, async () => {
    await sendUploadChunks(upload, onProgress);
    signal?.throwIfAborted();
    onFinalizing?.();
    // Aborting the HTTP request cannot undo a storage commit. Only the wait between busy responses is cancellable.
    const complete = await withFinalizationRetry(
      () => api.post<StorageChunkedResult>(`/api/storage/upload/${encodeURIComponent(session.id)}/complete`, undefined, params.identity),
      signal,
    );
    const progress = finishChunkedUpload(upload, complete.session);
    onProgress?.(progress);
    return complete;
  });
}
