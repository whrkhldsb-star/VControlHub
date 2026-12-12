/**
 * Media resumable upload — types.
 *
 * Lifecycle of a MediaUploadSession:
 *   PENDING (init) → UPLOADING (first chunk) → FINALIZING → COMPLETED
 *   PENDING/UPLOADING → CANCELLED (client / server TTL)
 *   FINALIZING → FAILED (pre-write failure or retained outcome requiring review)
 *
 * Chunk storage lives in uploadTmpDir()/<sessionId>/chunk-N (@/lib/runtime/work-dirs).
 * On COMPLETED, chunks are concatenated into the final image buffer and
 * handed off to the existing image pipeline; on CANCELLED/expired, the temp
 * dir is removed.
 */

export {
	DEFAULT_CHUNK_SIZE,
	DEFAULT_SESSION_TTL_MS,
	type InitMediaUploadInput,
	type MediaUploadSessionView,
} from "@/lib/storage/upload-types";

/** Hard cap on total upload size: 200 MiB. Above this we require the
 *  admin to use direct storage node upload instead. */
/** Default storage upload cap; the server reads STORAGE_UPLOAD_MAX_BYTES (getStorageUploadMaxBytes). */
export const MAX_TOTAL_SIZE = 2 * 1024 * 1024 * 1024;

/** Image decoding and variant generation happen in memory, so image uploads
 *  have a lower cap than ordinary resumable storage uploads. */
export const MAX_IMAGE_UPLOAD_BYTES = 20 * 1024 * 1024;

/** Hard cap on individual chunk size: 20 MiB. Larger chunks would
 *  exceed our request body limits. */
export const MAX_CHUNK_SIZE = 20 * 1024 * 1024;

/** Hard floor on chunk size: 64 KiB. Smaller chunks thrash the
 *  filesystem. */
export const MIN_CHUNK_SIZE = 64 * 1024;

/** Allowed MIME prefixes for chunked media upload. Image only (per
 *  existing /api/images/upload behaviour). */
export const ALLOWED_MIME_PREFIXES = ["image/"] as const;

/** Storage file resumable uploads accept any non-empty MIME (or
 *  application/octet-stream fallback). */
export const STORAGE_ALLOWED_MIME_PATTERN = /^[\w.+-]+\/[\w.+-]+$/;
