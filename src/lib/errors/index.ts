/**
 * Typed application errors for VControlHub.
 *
 * Replaces unstructured `throw new Error("文案")` so route handlers and
 * `apiCatch` can map error type → HTTP status + machine-readable `code`
 * (the unified API error response shape).
 *
 * Usage:
 *   import { AuthError, NotFoundError, ValidationError } from "@/lib/errors";
 *   throw new NotFoundError("用户不存在");                 // 404, code=NOT_FOUND
 *   throw new ValidationError("缺少 id", { field: "id" }); // 400, code=VALIDATION_FAILED
 *
 *   // Or fully custom:
 *   throw new AppError({ code: "QUOTA_EXCEEDED", message: "配额已满", status: 429 });
 *
 * In route handlers, just rely on `apiCatch(e)` — it will detect AppError
 * subclasses and produce the right status + code automatically.
 */

import type { ApiErrorCode } from "./api-error-codes";

export type AppErrorOptions = {
  code: ApiErrorCode;
  message: string;
  status: number;
  details?: unknown;
  /** Optional underlying cause (preserved for logging) */
  cause?: unknown;
};

/**
 * Base typed error. Carries `code` (machine-readable), `status` (HTTP),
 * and optional `details` payload (validation field errors, etc.).
 */
export class AppError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly details?: unknown;
  readonly cause?: unknown;

  constructor(options: AppErrorOptions) {
    super(options.message);
    this.name = "AppError";
    this.code = options.code;
    this.status = options.status;
    this.details = options.details;
    this.cause = options.cause;
  }
}

/** 401 — caller is not authenticated. */
export class AuthError extends AppError {
  constructor(message = "Authentication required", details?: unknown) {
    super({ code: "AUTH_REQUIRED", message, status: 401, details });
    this.name = "AuthError";
  }
}

/** 403 — authenticated but lacking permission. */
export class ForbiddenError extends AppError {
  /**
   * Survives the server-to-client boundary of a page render. A production
   * build hands the client error boundary a redacted copy of an error
   * thrown while rendering (name and message replaced, only `digest`
   * kept), so `error.name` cannot tell a permission refusal from a crash
   * there; this digest can. Next keeps a digest the error already carries.
   */
  readonly digest = FORBIDDEN_ERROR_DIGEST;

  constructor(message = "Access forbidden", details?: unknown) {
    super({ code: "FORBIDDEN", message, status: 403, details });
    this.name = "ForbiddenError";
  }
}

/** `error.digest` of a ForbiddenError as the client error boundary sees it. */
export const FORBIDDEN_ERROR_DIGEST = "FORBIDDEN";

export function isForbiddenErrorLike(error: { name?: string; digest?: string }): boolean {
  // eslint-disable-next-line no-restricted-syntax -- behind the client boundary the class is gone
  return error.name === "ForbiddenError" || error.digest === FORBIDDEN_ERROR_DIGEST;
}

/** 404 — resource not found. */
export class NotFoundError extends AppError {
  constructor(message = "Resource not found", details?: unknown) {
    super({ code: "NOT_FOUND", message, status: 404, details });
    this.name = "NotFoundError";
  }
}

/** 400 — input did not pass validation. `details` typically carries field errors. */
export class ValidationError extends AppError {
  constructor(message = "Validation failed", details?: unknown) {
    super({ code: "VALIDATION_FAILED", message, status: 400, details });
    this.name = "ValidationError";
  }
}

/** 409 — request conflicts with current state (duplicate slug, version race, etc.). */
export class ConflictError extends AppError {
  constructor(message = "Conflict", details?: unknown, code: "CONFLICT" | "FILE_AGENT_LOST_WRITES" = "CONFLICT") {
    super({ code, message, status: 409, details });
    this.name = "ConflictError";
  }
}

/** 429 — caller exceeded rate limit. */
export class RateLimitError extends AppError {
  constructor(message = "Rate limit exceeded", details?: unknown) {
    super({ code: "RATE_LIMITED", message, status: 429, details });
    this.name = "RateLimitError";
  }
}

/**
 * 422 (default) — business rule rejected the operation.
 *
 * Use when the request is well-formed but cannot proceed: e.g. "存储节点离线
 * 不能写入"、"备份策略已禁用"。 Distinguish from 400 (malformed input) and
 * 409 (concurrent state mismatch).
 */
export class BusinessError extends AppError {
  constructor(message: string, details?: unknown, status = 422) {
    super({ code: "BUSINESS_RULE_FAILED", message, status, details });
    this.name = "BusinessError";
  }
}

/** Type guard. */
export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}

/** The finalizer is occupied. Only this conflict permits a timed retry. */
export class UploadFinalizationBusyError extends AppError {
  constructor(message: string) {
    super({ code: "UPLOAD_FINALIZATION_BUSY", message, status: 409 });
    this.name = "UploadFinalizationBusyError";
  }
}

/** A storage write may have succeeded: clients must not automatically replay it. */
export class UploadOutcomeUnknownError extends AppError {
  constructor(message: string) {
    super({ code: "UPLOAD_OUTCOME_UNKNOWN", message, status: 409 });
    this.name = "UploadOutcomeUnknownError";
  }
}
