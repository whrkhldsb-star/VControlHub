/** Machine-readable codes shared by application errors and API responses. */
const codes = [
  // 401 — authentication
  "AUTH_REQUIRED",
  "AUTH_INVALID_TOKEN",
  "AUTH_EXPIRED",
  "PENDING_2FA_EXPIRED",
  "TWO_FACTOR_DISABLED",
  // 403 — authorization
  "FORBIDDEN",
  "PERMISSION_DENIED",
  // 400 — input validation
  "VALIDATION_FAILED",
  "INVALID_INPUT",
  "MISSING_FIELD",
  "INVALID_PORT",
  "INVALID_FORMAT",
  "TWO_FACTOR_INVALID_CODE",
  // 404 — resource not found
  "NOT_FOUND",
  "ROUTE_NOT_FOUND",
  // 409 — state conflict
  "UPLOAD_FINALIZATION_BUSY",
  "UPLOAD_OUTCOME_UNKNOWN",
  "FILE_AGENT_LOST_WRITES",
  "CONFLICT",
  "DUPLICATE",
  "VERSION_MISMATCH",
  // 422 — business rule
  "BUSINESS_RULE_FAILED",
  "QUOTA_EXCEEDED",
  "PRECONDITION_FAILED",
  // 429 — rate limit
  "RATE_LIMITED",
  "ACCOUNT_LOCKED",
  // 5xx — server errors
  "INTERNAL_ERROR",
  "DATABASE_ERROR",
  "EXTERNAL_SERVICE_ERROR",
  "SSH_GATEWAY_NOT_CONFIGURED",
  "TIMEOUT",
  // generic / fallback
  "GENERIC_ERROR",
  "METHOD_NOT_ALLOWED",
  "UNSUPPORTED_MEDIA_TYPE",
  "REQUEST_ENTITY_TOO_LARGE",
  "BAD_REQUEST",
] as const;

export type ApiErrorCode = (typeof codes)[number];

/** Frozen list of every legal code, in display order. */
export const ApiErrorCodeValues: ReadonlyArray<ApiErrorCode> = Object.freeze(codes);
