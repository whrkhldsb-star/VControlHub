/**
 * Client-side API error thrown by the api client (`@/lib/http/api-client`) for non-2xx responses.
 * Carries API error envelope fields (code, category, details) for front-end dispatch.
 */

import { categoryForCode, isApiErrorCode, toApiErrorCode, type ApiErrorCategory } from "@/lib/http/api-error-codes";
import { type ApiErrorCode } from "@/lib/errors/api-error-codes";

/**
 * Thrown by the client for every non-2xx response. The original response body
 * is preserved on `body` (typed loosely to support both the new
 * `{ code, message, error, details? }` envelope and any legacy body shape),
 * but the canonical `code`, `category`, and `message` fields are surfaced
 * for ergonomic dispatch in the front-end.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly category: ApiErrorCategory;
  readonly body: Record<string, unknown>;
  readonly details?: unknown;

  constructor(status: number, body: Record<string, unknown>) {
    // Prefer the canonical `message` field (API error envelope), fall back to
    // the legacy `error` mirror, fall back to statusText.
    const rawMessage =
      (typeof body.message === "string" && body.message) ||
      (typeof body.error === "string" && body.error) ||
      `API Error ${status}`;
    super(rawMessage);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
    this.code = isApiErrorCode(body.code) ? body.code : toApiErrorCode(body.code);
    this.category = categoryForCode(this.code);
    // Pass `details` through when present; otherwise drop it to avoid
    // leaking server-internal noise into the UI.
    this.details = process.env.NODE_ENV === "production"
      ? undefined
      : body.details !== undefined
        ? body.details
        : undefined;
  }
}

/**
 * Thrown when a request got no answer at all — the server is restarting, the network is down, the connection
 * was cut. Not an ApiError: there is neither a status nor a body. Its message is a sentence in the page's
 * language (see apiRequest); what the browser itself said is kept as `cause`.
 */
export class NetworkError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "NetworkError";
  }
}
