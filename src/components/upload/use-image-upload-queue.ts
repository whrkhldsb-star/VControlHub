"use client";

import { useRef, useState } from "react";

import { withRateLimitRetry } from "@/components/storage/rate-limit-retry";
import {
  finishChunkedUpload,
  openChunkedUpload,
  sendUploadChunks,
} from "@/components/upload/chunked-upload-transport";
import { formatBytes } from "@/lib/format/bytes";
import { api, ApiError } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import type { TFn } from "@/lib/i18n/core";
import { useI18n } from "@/lib/i18n/use-locale";
import { DEFAULT_CHUNK_SIZE, type MediaUploadSessionView } from "@/lib/storage/client";
import { MAX_IMAGE_UPLOAD_BYTES } from "@/lib/upload/types";

/** From this size a picture goes in chunks, so that sending it again after an interruption resumes it. */
export const CHUNKED_THRESHOLD_BYTES = DEFAULT_CHUNK_SIZE;

/** Where the pictures go: a storage node and directory for the linked copy ("" for none) and an album. */
export type ImageUploadTarget = { storageNodeId: string; relativePath: string; album: string };
export type ImageUploadItem = {
  name: string;
  status: "pending" | "uploading" | "success" | "error";
  /** What the row says beside its status: a failure's reason, a wait, the chunks sent so far. */
  message?: string;
};
export type ImageUploadProgress = { current: number; success: number; failure: number; items: ImageUploadItem[] };
export type ImageUploadResult = { success: number; failure: number };

function imageForm(file: File, { storageNodeId, relativePath, album }: ImageUploadTarget): FormData {
  const form = new FormData();
  form.append("file", file);
  if (album) form.append("album", album);
  // The directory places the linked copy only: without a node there is no copy to place.
  if (storageNodeId) {
    form.append("storageNodeId", storageNodeId);
    if (relativePath) form.append("relativePath", relativePath);
  }
  return form;
}

/** One picture in chunks; an unfinished session of the same file is resumed. Resolves with the image's id. */
async function sendInChunks(file: File, target: ImageUploadTarget, t: TFn, say: (message: string) => void): Promise<string> {
  const transfer = await openChunkedUpload({
    kind: "media",
    file,
    storageNodeId: target.storageNodeId || undefined,
    relativePath: target.storageNodeId ? target.relativePath : undefined,
    messages: { unknown: t("storageUpload.unknown"), finalizing: t("storageUpload.finalizing") },
  });
  let session = transfer.session;
  let imageId = session.resultImageId;
  if (session.status !== "COMPLETED") {
    await sendUploadChunks(transfer, (chunks) => say(t(chunks.resumed ? "imageUpload.chunksResumed" : "imageUpload.chunks", {
      current: chunks.receivedChunks.length, total: chunks.totalChunks, pct: chunks.percent,
    })));
    const complete = await api.post<{ session: MediaUploadSessionView; image: { id: string } }>(
      `/api/images/upload/${encodeURIComponent(session.id)}/complete`,
    );
    session = complete.session;
    imageId = complete.image.id;
  }
  if (!imageId) throw new ApiError(409, { code: "UPLOAD_OUTCOME_UNKNOWN", message: t("storageUpload.unknown") });
  finishChunkedUpload(transfer, session);
  return imageId;
}

/** Sends one picture. Resolves with what its row says beside "done", if anything. */
async function sendImage(file: File, target: ImageUploadTarget, t: TFn, say: (message: string) => void): Promise<string | undefined> {
  if (!file.type.startsWith("image/")) throw new Error(t("imageUpload.notImage"));
  if (file.size > MAX_IMAGE_UPLOAD_BYTES) throw new Error(t("imageUpload.tooLarge", { max: formatBytes(MAX_IMAGE_UPLOAD_BYTES) }));
  // A 429 is answered before the server reads the request, so nothing was stored and the same request can go
  // again: wait as long as the server asked instead of failing every picture past the limit.
  const patiently = <T,>(send: () => Promise<T>) => withRateLimitRetry(send, {
    onWait: ({ delayMs }) => say(t("imageUpload.rateLimited", { seconds: Math.ceil(delayMs / 1000) })),
    onResume: () => say(""),
  });
  if (file.size < CHUNKED_THRESHOLD_BYTES) {
    await patiently(() => api.post("/api/images/upload", imageForm(file, target)));
    return undefined;
  }
  const imageId = await patiently(() => sendInChunks(file, target, t, say));
  if (!target.album) return undefined;
  // A chunked upload carries no album: the image is filed once it exists. It stays uploaded if that fails.
  try {
    await patiently(() => api.post("/api/images/batch", { action: "moveAlbum", ids: [imageId], album: target.album }));
    return undefined;
  } catch (error) {
    return t("imageUpload.notFiled", { message: getErrorMessage(error, t("imageUpload.failed")) });
  }
}

/** Uploads pictures one after the other into the image bed; each row of `progress` says how its picture went. */
export function useImageUploadQueue() {
  const { t } = useI18n();
  const [progress, setProgress] = useState<ImageUploadProgress | null>(null);
  const [uploading, setUploading] = useState(false);
  const busy = useRef(false);

  async function upload(files: File[], target: ImageUploadTarget): Promise<ImageUploadResult | null> {
    if (busy.current || files.length === 0) return null;
    busy.current = true;
    setUploading(true);
    const counts = { success: 0, failure: 0 };
    setProgress({ current: 0, ...counts, items: files.map((file) => ({ name: file.name, status: "pending" })) });
    const mark = (index: number, patch: Partial<ImageUploadItem>) => {
      const { success, failure } = counts;
      setProgress((prev) => prev && {
        current: Math.max(prev.current, index + 1), success, failure,
        items: prev.items.map((item, i) => (i === index ? { ...item, ...patch } : item)),
      });
    };
    try {
      for (const [index, file] of files.entries()) {
        mark(index, { status: "uploading" });
        try {
          const message = await sendImage(file, target, t, (text) => mark(index, { message: text || undefined }));
          counts.success += 1;
          mark(index, { status: "success", message });
        } catch (error) {
          counts.failure += 1;
          mark(index, { status: "error", message: getErrorMessage(error, t("imageUpload.failed")) });
        }
      }
    } finally {
      busy.current = false;
      setUploading(false);
    }
    return counts;
  }

  return { progress, uploading, upload };
}
