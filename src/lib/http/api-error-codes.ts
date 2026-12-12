import { ApiErrorCodeValues, type ApiErrorCode } from "@/lib/errors/api-error-codes";

export { ApiErrorCodeValues, type ApiErrorCode };

/** Type guard — narrows an arbitrary `unknown` (e.g. a parsed JSON body) to a known code. */
export function isApiErrorCode(value: unknown): value is ApiErrorCode {
  return typeof value === "string" && (ApiErrorCodeValues as ReadonlyArray<string>).includes(value);
}

/**
 * Defensive coercion for responses from older clients/routes that may emit
 * unrecognised codes (e.g. legacy `"GENERIC_ERROR"` strings or values from
 * a previous build of the app). Unknown codes collapse to `"GENERIC_ERROR"`.
 */
export function toApiErrorCode(value: unknown): ApiErrorCode {
  return isApiErrorCode(value) ? value : "GENERIC_ERROR";
}

// ── Categorisation (UI hint, NOT a routing decision) ──────────────
export type ApiErrorCategory =
  | "auth"
  | "permission"
  | "validation"
  | "notfound"
  | "conflict"
  | "business"
  | "ratelimit"
  | "server"
  | "unknown";

const CODE_CATEGORY: Readonly<Record<ApiErrorCode, ApiErrorCategory>> = Object.freeze({
  AUTH_REQUIRED: "auth",
  AUTH_INVALID_TOKEN: "auth",
  AUTH_EXPIRED: "auth",
  PENDING_2FA_EXPIRED: "auth",
  TWO_FACTOR_DISABLED: "auth",
  FORBIDDEN: "permission",
  PERMISSION_DENIED: "permission",
  VALIDATION_FAILED: "validation",
  INVALID_INPUT: "validation",
  MISSING_FIELD: "validation",
  INVALID_PORT: "validation",
  INVALID_FORMAT: "validation",
  TWO_FACTOR_INVALID_CODE: "validation",
  NOT_FOUND: "notfound",
  ROUTE_NOT_FOUND: "notfound",
  UPLOAD_FINALIZATION_BUSY: "conflict",
  UPLOAD_OUTCOME_UNKNOWN: "conflict",
  FILE_AGENT_LOST_WRITES: "conflict",
  CONFLICT: "conflict",
  DUPLICATE: "conflict",
  VERSION_MISMATCH: "conflict",
  BUSINESS_RULE_FAILED: "business",
  QUOTA_EXCEEDED: "business",
  PRECONDITION_FAILED: "business",
  RATE_LIMITED: "ratelimit",
  ACCOUNT_LOCKED: "ratelimit",
  INTERNAL_ERROR: "server",
  DATABASE_ERROR: "server",
  EXTERNAL_SERVICE_ERROR: "server",
  TIMEOUT: "server",
  GENERIC_ERROR: "unknown",
  METHOD_NOT_ALLOWED: "validation",
  UNSUPPORTED_MEDIA_TYPE: "validation",
  REQUEST_ENTITY_TOO_LARGE: "validation",
  BAD_REQUEST: "validation",
});

/**
 * Map a code to its {@link ApiErrorCategory}. Used by the front-end to pick
 * the toast/alert variant and to decide whether to redirect to /login.
 */
export function categoryForCode(code: ApiErrorCode): ApiErrorCategory {
  return CODE_CATEGORY[code];
}
