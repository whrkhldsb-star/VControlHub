import { AppError } from "@/lib/errors";

/** Default chunk size (5 MiB). Small enough for fast resume, large enough to
 *  keep HTTP overhead < 5% for a 100MB upload. */
export const DEFAULT_CHUNK_SIZE = 5 * 1024 * 1024;

/** Default TTL for a session: 24h from init. Sweeper removes expired
 *  sessions + their temp dir. */
export const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

/** Effective shape of a session for client consumption. Internal-only
 *  fields (e.g. raw `receivedChunks` array) are summarised. */
export interface MediaUploadSessionView {
  id: string;
  filename: string;
  mimeType: string;
  totalSize: number | string;
  chunkSize: number;
  totalChunks: number;
  /** Indices that have been received (sorted ascending, deduped). */
  receivedChunks: number[];
  /** Indices still missing. */
  missingChunks: number[];
  storageNodeId: string | null;
  relativePath: string | null;
  status:
    | "PENDING"
    | "UPLOADING"
    | "FINALIZING"
    | "COMPLETED"
    | "CANCELLED"
    | "FAILED";
  resultImageId: string | null;
  checksum: string | null;
  errorMessage: string | null;
  /** Target may already contain bytes; do not automatically retry. */
  recoveryRequired?: boolean;
  completedAt: string | null;
  expiresAt: string; // ISO 8601
  createdAt: string;
  updatedAt: string;
}

/** Input for `initMediaUploadSession`. */
export interface InitMediaUploadInput {
  userId: string;
  filename: string;
  mimeType: string;
  totalSize: number;
  chunkSize?: number;
  storageNodeId?: string;
  relativePath?: string;
  ttlMs?: number;
  /** Images may use an indexed directory as their publication destination. */
  imageDestination?: boolean;
  /** Optional session for storage ACL when targeting a node/path. */
  session?: import("@/lib/auth/session").SessionPayload;
}

/** A refused step of a chunked upload: its reason goes out as details.code; a session that is gone is a 404. */
export class MediaUploadError extends AppError {
  readonly reason: string;
  constructor(reason: string, message: string) {
    const gone = reason === "session_not_found";
    super({ code: gone ? "NOT_FOUND" : "VALIDATION_FAILED", status: gone ? 404 : 400, message, details: { code: reason } });
    this.reason = reason;
    this.name = "MediaUploadError";
  }
}
