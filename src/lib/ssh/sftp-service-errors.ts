import { AppError, BusinessError, ConflictError, ForbiddenError, NotFoundError, isAppError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { isHostKeyRejection } from "@/lib/ssh/host-key-error";
import { HostKeyNotPinnedError } from "./refusals";

/**
 * Translate a raw SFTP/SSH error into a typed AppError with an accurate status
 * and a message safe to show the user. Without this, servers-side SFTP routes
 * let plain Errors reach `apiCatch(e, 500, ...)`, which — because the status is
 * >=500 — replaces the real reason ("no such file", "permission denied", "disk
 * full") with a generic fallback and always reports 500. AppErrors are passed
 * through by apiCatch, so mapping here restores useful errors and correct codes.
 */
export function mapSftpError(error: unknown): never {
  if (isAppError(error)) throw error;
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  const lower = message.toLowerCase();

  if (code === "ENOENT" || code === 2 || /no such file|not found|不存在/.test(lower)) {
    throw new NotFoundError(message || t("backend.sftp.remotePathNotFound"));
  }
  if (
    code === 3 || // SSH_FX_PERMISSION_DENIED
    code === "EACCES" ||
    /permission denied|access denied|拒绝访问|not permitted/.test(lower)
  ) {
    throw new ForbiddenError(message || t("backend.sftp.permissionDenied"));
  }
  if (/not empty|目录非空|directory is not empty/.test(lower)) {
    throw new ConflictError(message);
  }
  if (/no space left|disk full|quota exceeded|磁盘空间/.test(lower)) {
    throw new BusinessError(message);
  }
  // Unknown remote failure: surface the real message as a 502 (upstream/remote
  // fault) so it is preserved rather than masked by the generic 500 fallback.
  throw new AppError({ code: "EXTERNAL_SERVICE_ERROR", message: message || t("backend.sftp.operationFailed"), status: 502 });
}

/**
 * Map a raw SSH transport error from session setup into a typed AppError.
 * Host-key verification failures (enforced pinning rejecting an unpinned or
 * changed host key) become a BusinessError whose message tells the operator
 * to pin the fingerprint first; other transport errors keep the original
 * detail appended to a translated prefix.
 */
export function mapSshConnectError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (isHostKeyRejection(error)) {
    return new HostKeyNotPinnedError();
  }
  return new Error(`SSH connection error: ${message}`);
}
