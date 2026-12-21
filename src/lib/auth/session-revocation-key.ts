/**
 * Keys of `revoked_session_ids` (see `revokeSessionToken` in ./session).
 *
 * One sign-in keeps one key for its whole life: the cookie's `sid`, which a
 * customer switch carries over to the re-signed cookie. A cookie without one
 * is not a session of this hub: it is refused, and its holder signs in again.
 * A pending second-factor challenge is keyed by its nonce under `2fa:`, which
 * cannot collide with a `sid`.
 *
 * A leaf module: the WebSocket sign-out fan-out binds sockets to these keys,
 * and many route tests mock `@/lib/auth/session` partially.
 */
import { decodeBase64Url, verifyHmacTokenSignature } from "./hmac-token";
import { getSessionSecret } from "./session-secret";

/** A minted `sid`: 22 base64url characters. */
export const SESSION_ID_RE = /^[A-Za-z0-9_-]{22}$/;

/** The 16-byte hex nonce of a pending second-factor challenge. */
export const PENDING_2FA_NONCE_RE = /^[a-f0-9]{32}$/;

/** Whether a signed payload carries a well-formed `sid`. */
export function hasSessionId<T extends { sid?: unknown }>(payload: T): payload is T & { sid: string } {
  return typeof payload.sid === "string" && SESSION_ID_RE.test(payload.sid);
}

/** The revocation key of a pending second-factor challenge. */
export function pending2faRevocationKey(nonce: string): string {
  return `2fa:${nonce}`;
}

/**
 * The revocation key of a session cookie this hub signed, read without any
 * database access; null for anything else (a forged or malformed value, a
 * pending second-factor ticket, a cookie without `sid`). Expiry is not checked:
 * the key only names the sign-in, whether that sign-in may still be used is
 * `verifySessionToken`'s call.
 */
export function verifiedSessionRevocationKey(token: string): string | null {
  const [encodedPayload, signature, extra] = token.split(".", 3);
  if (!encodedPayload || !signature || extra !== undefined) return null;
  try {
    if (!verifyHmacTokenSignature(encodedPayload, signature, getSessionSecret())) return null;
    const payload = JSON.parse(decodeBase64Url(encodedPayload)) as { userId?: unknown; sid?: unknown; pending2fa?: unknown } | null;
    if (!payload || typeof payload !== "object" || typeof payload.userId !== "string" || payload.pending2fa === true) return null;
    return hasSessionId(payload) ? payload.sid : null;
  } catch {
    // No usable signing secret, or not JSON: not a session cookie of this hub.
    return null;
  }
}
