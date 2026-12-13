import { createHash } from "node:crypto";

export type AccountLockoutState = {
  failCount: number;
  lockedUntil: number | null;
  lastFailureAt: number;
};

export type FailureCounter = { key: string; maxFailures: number };

export interface RateLimitStore {
  /**
   * Add a timestamp for the given key. Returns the timestamps in the window,
   * oldest first. With `keepNewest`, only that many of the newest are kept
   * and returned: a limiter of N needs N + 1 of them to decide and to compute
   * the retry delay, however many requests arrived. Without it every attempt
   * of the window stayed in the bucket, rejected ones included, so each check
   * of a client that kept sending cost as much as it had already sent (in
   * Redis the whole window came back over the wire on every request).
   */
  addAndGetWindow(
    _key: string,
    _timestamp: number,
    _windowMs: number,
    _keepNewest?: number,
  ): Promise<number[]>;
  /** Reserve capacity before verifying. A crashed verifier's reservation expires. */
  reserveChallenge(key: string, ticket: string, windowMs: number, limit: number): Promise<boolean>;
  /** Release this ticket or charge a failure. Returns true when the failure locks the account. */
  settleChallenge(key: string, ticket: string, failed: boolean, windowMs: number, limit: number): Promise<boolean>;
  /** Shared account-lockout state (multi-instance when Redis is configured). */
  getLockout(_key: string): Promise<AccountLockoutState | null>;
  setLockout(
    _key: string,
    _state: AccountLockoutState,
    _ttlMs: number,
  ): Promise<void>;
  /** Charge one failure to every supplied counter atomically. Results follow the input order. */
  recordFailures(_counters: FailureCounter[], _lockoutMs: number, _retentionMs: number): Promise<AccountLockoutState[]>;
  deleteLockouts(_keys: string[]): Promise<void>;
  /**
   * Atomically claim a one-time replay nonce for `ttlMs`.
   * Returns `true` only if recorded; `false` on replay or exhausted capacity.
   */
  claimReplayNonce(_key: string, _ttlMs: number): Promise<boolean>;
}

// Keys embed request-controlled text (user names, paths): bound each key so unauthenticated
// traffic cannot grow a store without limit between cleanup passes.
const MAX_STORE_KEY_CHARS = 256;

export function boundedKey(key: string): string {
  if (key.length <= MAX_STORE_KEY_CHARS) return key;
  return `${key.slice(0, 128)}#${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
}

/**
 * The namespace a bucket is capped in. Path-derived buckets from `withRateLimit` ("/api/…:ip") share
 * one namespace; every other identifier is "<prefix>:…" with a prefix fixed in code (login, share-password, …).
 *
 * One shared cap let anonymous requests to made-up paths push the login and share-password counters out
 * (the oldest key went first, live or not), handing an attacker fresh guesses after every flood. With a
 * cap per namespace a flood can only evict buckets of its own kind.
 */
export function rateLimitNamespace(key: string): string {
  if (key.startsWith("/")) return "path";
  const colon = key.indexOf(":");
  return colon > 0 ? key.slice(0, Math.min(colon, 64)) : "other";
}
