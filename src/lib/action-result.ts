import { NextResponse } from "next/server";

import { toJsonDto } from "@/lib/format/bigint-json";
import { apiError } from "@/lib/http/api-error";
import type { ApiErrorCode } from "@/lib/http/api-error-codes";

type ActionSuccess<T> = { ok: true; data: T };
type ActionFailure = { ok: false; code: ApiErrorCode; message: string; details?: unknown };

/** Expected mutation outcomes inside the process. Only the route chooses the HTTP representation. */
export type ActionResult<T> = ActionSuccess<T> | ActionFailure;

export function ok<T>(data: T): ActionSuccess<T> {
  return { ok: true, data };
}

export function err(code: ApiErrorCode, message: string, details?: unknown): ActionFailure {
  const failure: ActionFailure = { ok: false, code, message };
  if (details !== undefined) failure.details = details;
  return failure;
}

// The UI categories group codes with different HTTP statuses (e.g. 400 and 413).
const defaultStatus: Record<ApiErrorCode, number> = {
  AUTH_REQUIRED: 401,
  AUTH_INVALID_TOKEN: 401,
  AUTH_EXPIRED: 401,
  PENDING_2FA_EXPIRED: 401,
  TWO_FACTOR_DISABLED: 400,
  FORBIDDEN: 403,
  PERMISSION_DENIED: 403,
  VALIDATION_FAILED: 400,
  INVALID_INPUT: 400,
  MISSING_FIELD: 400,
  INVALID_PORT: 400,
  INVALID_FORMAT: 400,
  TWO_FACTOR_INVALID_CODE: 400,
  NOT_FOUND: 404,
  ROUTE_NOT_FOUND: 404,
  UPLOAD_FINALIZATION_BUSY: 409,
  UPLOAD_OUTCOME_UNKNOWN: 409,
  FILE_AGENT_LOST_WRITES: 409,
  CONFLICT: 409,
  DUPLICATE: 409,
  VERSION_MISMATCH: 409,
  BUSINESS_RULE_FAILED: 422,
  QUOTA_EXCEEDED: 422,
  PRECONDITION_FAILED: 422,
  RATE_LIMITED: 429,
  ACCOUNT_LOCKED: 429,
  INTERNAL_ERROR: 500,
  DATABASE_ERROR: 503,
  EXTERNAL_SERVICE_ERROR: 502,
  TIMEOUT: 504,
  GENERIC_ERROR: 400,
  METHOD_NOT_ALLOWED: 405,
  UNSUPPORTED_MEDIA_TYPE: 415,
  REQUEST_ENTITY_TOO_LARGE: 413,
  BAD_REQUEST: 400,
};

/** Send the route's original success payload or the standard API error envelope. */
export function toResponse<T>(
  result: ActionResult<T>,
  options: { successStatus?: number; errorStatus?: number } = {},
): NextResponse {
  if (!result.ok) {
    const { code, message, details } = result;
    return apiError({ code, message, details, status: options.errorStatus ?? defaultStatus[code] });
  }
  const status = options.successStatus ?? (result.data === undefined ? 204 : 200);
  if (result.data === undefined || status === 204 || status === 205) return new NextResponse(null, { status });
  return NextResponse.json(toJsonDto(result.data), { status });
}
