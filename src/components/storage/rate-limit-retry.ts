import { ApiError } from "@/lib/http/api-client-error";

/**
 * Waiting out HTTP 429 for uploads that are one request per file (S3-P1-3, S3-P1-4).
 *
 * A rate limit is checked before the server reads the request body, so a 429 means nothing was written
 * and the same request can be sent again. The page used to show the 31st small file of a folder (or the
 * sixth picture of a selection) as failed for good; it now waits as long as the server asked and retries.
 */

/** How many times one request is sent again after a 429 before it is reported as failed. */
export const RATE_LIMIT_MAX_RETRIES = 5;
/** The longest single wait: the server's windows are one minute, plus a little for clock difference. */
export const RATE_LIMIT_MAX_WAIT_MS = 65_000;
/** The shortest wait, so a "retry now" answer cannot turn into a tight loop. */
export const RATE_LIMIT_MIN_WAIT_MS = 500;
/** First step of the fallback backoff, doubled per attempt, when the answer does not say how long to wait. */
const FALLBACK_BASE_WAIT_MS = 2_000;

export function isRateLimitedError(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status === 429;
}

/**
 * How long to wait before the next attempt (`attempt` counts from 0).
 *
 * `retryAfter` is what the server said: the 429 body's `retryAfterMs` (the app mirrors its Retry-After
 * header there, because a parsed error no longer has headers), or a raw Retry-After header value — a
 * number of seconds or an HTTP date. Without it the wait doubles from two seconds. Always within
 * [RATE_LIMIT_MIN_WAIT_MS, RATE_LIMIT_MAX_WAIT_MS].
 */
export function rateLimitRetryDelayMs(
  retryAfter: { retryAfterMs?: unknown; retryAfterHeader?: string | null } | null | undefined,
  attempt: number,
  now = Date.now(),
): number {
  let wait: number | null = null;
  const fromBody = retryAfter?.retryAfterMs;
  if (typeof fromBody === "number" && Number.isFinite(fromBody) && fromBody >= 0) wait = fromBody;
  const header = retryAfter?.retryAfterHeader?.trim();
  if (wait === null && header) {
    if (/^\d+$/.test(header)) wait = Number(header) * 1000;
    else if (Number.isFinite(Date.parse(header))) wait = Date.parse(header) - now;
  }
  if (wait === null) wait = FALLBACK_BASE_WAIT_MS * 2 ** Math.max(0, attempt);
  return Math.min(RATE_LIMIT_MAX_WAIT_MS, Math.max(RATE_LIMIT_MIN_WAIT_MS, Math.ceil(wait)));
}

/** A timer that an AbortSignal ends early, rejecting with the signal's reason. */
export function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export type RateLimitRetryOptions = {
  /** Ends a wait early (pause, cancel, leaving the page). The request itself is the caller's to abort. */
  signal?: AbortSignal;
  /** Called before each wait, e.g. to show "waiting for the rate limit" on the item. */
  onWait?: (info: { attempt: number; delayMs: number }) => void;
  /** Called when a wait is over and the request is about to be sent again. */
  onResume?: () => void;
  maxRetries?: number;
  /** Replaced in tests. */
  delay?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

/**
 * Run `send`; when it is refused with 429, wait as long as the server asked (capped) and run it again,
 * up to `maxRetries` times. Every other outcome — and the last 429 — is the caller's, unchanged.
 */
export async function withRateLimitRetry<T>(send: () => Promise<T>, options: RateLimitRetryOptions = {}): Promise<T> {
  const maxRetries = options.maxRetries ?? RATE_LIMIT_MAX_RETRIES;
  const delay = options.delay ?? abortableDelay;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await send();
    } catch (error) {
      if (!isRateLimitedError(error) || attempt >= maxRetries) throw error;
      const delayMs = rateLimitRetryDelayMs({ retryAfterMs: error.body.retryAfterMs }, attempt);
      options.onWait?.({ attempt: attempt + 1, delayMs });
      await delay(delayMs, options.signal);
      options.onResume?.();
    }
  }
}
