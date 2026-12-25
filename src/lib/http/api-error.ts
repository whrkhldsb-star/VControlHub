/**
 * Unified API error response — emits `{ code, message, details? }`.
 *
 * Backwards compatible with the legacy `apiError(status, message)` signature
 * so existing call sites keep working while new code can opt into structured
 * errors via the object form or by throwing typed `AppError` subclasses
 * (see `lib/errors/index.ts`).
 *
 * Recommended usage in route handlers:
 *
 *   import { apiCatch } from "@/lib/http/api-error";
 *   import { ValidationError, NotFoundError } from "@/lib/errors";
 *
 *   try {
 *     const parsed = schema.safeParse(input);
 *     if (!parsed.success) {
 *       throw new ValidationError("输入校验失败", parsed.error.flatten().fieldErrors);
 *     }
 *     const item = await getItem(id);
 *     if (!item) throw new NotFoundError("条目不存在");
 *     return NextResponse.json(item);
 *   } catch (e) {
 *     return apiCatch(e);
 *   }
 *
 * Direct construction is also supported:
 *
 *   return apiError({ code: "INVALID_PORT", message: "端口非法", status: 400 });
 *   return apiError(403, "无权访问");                // legacy form, code=GENERIC_ERROR
 */

import { NextResponse } from "next/server";
import { toJsonDto } from "@/lib/format/bigint-json";
import { createLogger } from "@/lib/logging";
import { isAppError } from "@/lib/errors";
import { type ApiErrorCode } from "@/lib/errors/api-error-codes";
import { describeInternalFailure } from "./error-message";

const logger = createLogger("api");

/** Wire format for every error response served by API routes. */
export type ApiErrorBody = {
  code: ApiErrorCode;
  message: string;
  details?: unknown;
  /** Legacy `error` mirror — kept until all clients migrate to `message`. */
  error: string;
};

export type ApiErrorOptions = {
  code: ApiErrorCode;
  message: string;
  status: number;
  details?: unknown;
};

function buildBody(opts: ApiErrorOptions): ApiErrorBody {
  const body: ApiErrorBody = {
    code: opts.code,
    message: opts.message,
    // Mirror `message` into the legacy `error` field so existing front-end
    // code that reads `body.error` keeps working through the migration.
    error: opts.message,
  };
  if (opts.details !== undefined) body.details = toJsonDto(opts.details);
  return body;
}

/**
 * Return a standardized JSON error response.
 *
 * Three accepted forms:
 *   apiError({ code, message, status, details? })   // structured (preferred)
 *   apiError(status, message)                       // legacy (auto code=GENERIC_ERROR)
 *   apiError(status, message, code)                 // legacy with explicit code
 */
export function apiError(options: ApiErrorOptions): NextResponse;
export function apiError(status: number, message: string, code?: ApiErrorCode): NextResponse;
export function apiError(
  a: ApiErrorOptions | number,
  b?: string,
  c?: ApiErrorCode,
): NextResponse {
  let opts: ApiErrorOptions;
  if (typeof a === "number") {
    opts = {
      code: c ?? "GENERIC_ERROR",
      message: b ?? "Request failed",
      status: a,
    };
  } else {
    opts = a;
  }
  return NextResponse.json(buildBody(opts), { status: opts.status });
}

/**
 * Catch handler for API routes. Recognises three shapes:
 *
 *   - `AppError` subclasses (lib/errors/index.ts) → use their `code`, `status`, `details`.
 *   - Plain `Error` / unknown                → fall back to `fallbackStatus` + `fallbackMessage`.
 *
 * 5xx responses are logged: as an error what went wrong here, as a warning what a typed error says about a server,
 * a storage node or a provider that did not answer. 4xx responses are not (avoid log spam from user input).
 */
export function apiCatch(
  e: unknown,
  fallbackStatus = 500,
  fallbackMessage = "Operation failed",
): NextResponse {
  let opts: ApiErrorOptions;

  if (isAppError(e)) {
    opts = {
      code: e.code,
      // AppError messages are intentional product copy; keep them.
      message: e.message,
      status: e.status,
      details: e.details,
    };
  } else if (e instanceof Error) {
    // Plain `Error`s are internal faults (Prisma, fs, fetch…): their
    // messages carry server paths, SQL fragments and stack context, and
    // must never reach the client — regardless of the route's configured
    // fallbackStatus. Routes that want to show copy for an expected
    // failure must throw a typed AppError (ValidationError et al). What the
    // disk of this host refused is said in words of ours, without the path.
    const isServerError = fallbackStatus >= 500;
    opts = {
      code: isServerError ? "INTERNAL_ERROR" : "GENERIC_ERROR",
      message: describeInternalFailure(fallbackMessage, e),
      status: fallbackStatus,
    };
    // 5xx is logged once below, with every other server error.
    if (!isServerError) {
      // A 4xx fallback swallowing an unexpected internal exception hides a
      // real fault behind a client-looking status — keep it observable.
      logger.warn("unexpected route error", e, { fallbackStatus });
    }
  } else {
    opts = {
      code: "INTERNAL_ERROR",
      message: fallbackMessage,
      status: fallbackStatus,
    };
  }

  if (opts.status > 500 && isAppError(e)) logger.warn(opts.message, e);
  else if (opts.status >= 500) logger.error(opts.message, e);

  return NextResponse.json(buildBody(opts), { status: opts.status });
}
