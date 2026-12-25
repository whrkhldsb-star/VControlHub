/**
 * Sign-out fan-out to live sockets.
 *
 * Signing out one device must end two things without touching the account's
 * other devices (bumping `User.sessionEpoch` would sign out every device):
 *
 *  - the cookie itself: `/api/auth/signout` records its session id in
 *    `revoked_session_ids` (see `revokeSessionToken` in lib/auth/session), so
 *    `verifySessionToken` rejects it on every instance and after any restart,
 *    until it would have expired anyway;
 *  - what this cookie opened and keeps open on its own: the notification
 *    socket, remote desktops, terminals, and keep-alive shells waiting
 *    detached for a reconnect. Each of those re-checks the session only
 *    periodically, and a detached shell has no socket to re-check at all.
 *
 * For the second, the route then publishes the signed-out sign-in's digest on
 * the notification bus (Redis pub/sub, PostgreSQL NOTIFY or in-process,
 * whichever the deployment runs), which every web instance and the terminal
 * gateway subscribe to. Each process hands it to the handlers registered here,
 * and those close what is bound to that sign-in at once; the user's other
 * sessions stay untouched. Only the digest travels: the cookie itself never
 * leaves the request that carried it. A missed bus message is not a hole: the
 * next periodic re-check hits the durable revocation.
 *
 * The digest names the sign-in, not the cookie string: switching customers
 * re-signs the cookie but keeps its session id, so a terminal or desktop opened
 * before the switch closes when the switched cookie signs out, exactly as the
 * durable revocation (keyed the same way) already refuses both copies.
 */
import { createHash } from "node:crypto";

import { verifiedSessionRevocationKey } from "@/lib/auth/session-revocation-key";
import { createLogger } from "@/lib/logging";
import { getNotificationBus } from "@/lib/notification/bus";

const logger = createLogger("ws:session-signout");

/** Bus message type; never a notification, so it is never pushed to a browser. */
export const SESSION_SIGNOUT_MESSAGE_TYPE = "session_signout";

/** Wildcard marker meaning every session of `userId` was revoked ("sign out everywhere"). */
export const ALL_SESSIONS_TOKEN_HASH = "*";

export type SessionSignoutMessage = { type: typeof SESSION_SIGNOUT_MESSAGE_TYPE; tokenHash: string };

/**
 * The digest sockets and shells are bound to: one-way, so a leaked bus message
 * names no usable credential. For a cookie this hub signed it is derived from
 * the sign-in's stable revocation key (its `sid`, see
 * `session-revocation-key.ts`), so every customer-switched copy of one sign-in
 * shares it; anything else (never a session) falls back to the raw value.
 */
export function sessionTokenHash(token: string): string {
  const signIn = verifiedSessionRevocationKey(token);
  return signIn ? signInDigest(signIn) : createHash("sha256").update(`vch-session-signout:${token}`).digest("hex");
}

/** The digest of one sign-in, named by its revocation key: what {@link sessionTokenHash} gives every cookie of it. */
function signInDigest(sid: string): string {
  return createHash("sha256").update(`vch-session-signout:sid:${sid}`).digest("hex");
}

/** Tell every process that this session cookie's sign-in was signed out. */
export function publishSessionSignout(userId: string, token: string): void {
  const message: SessionSignoutMessage = { type: SESSION_SIGNOUT_MESSAGE_TYPE, tokenHash: sessionTokenHash(token) };
  getNotificationBus().publish(userId, message);
}

/**
 * The same for a sign-in named by its revocation key, without its cookie: a device the account signed out from
 * another one (its list of signed-in devices). What that device opened closes as if it had signed out itself.
 */
export function publishSignInSignout(userId: string, sid: string): void {
  const message: SessionSignoutMessage = { type: SESSION_SIGNOUT_MESSAGE_TYPE, tokenHash: signInDigest(sid) };
  getNotificationBus().publish(userId, message);
}

/** Tell every process that ALL sessions of `userId` were revoked (e.g. signout-all). */
export function publishUserSignoutAll(userId: string): void {
  const message: SessionSignoutMessage = { type: SESSION_SIGNOUT_MESSAGE_TYPE, tokenHash: ALL_SESSIONS_TOKEN_HASH };
  getNotificationBus().publish(userId, message);
}

/** The digest a sign-out message carries (`"*"` for all sessions of the user); null for anything else. */
export function readSessionSignout(message: unknown): string | null {
  if (!message || typeof message !== "object") return null;
  const { type, tokenHash } = message as { type?: unknown; tokenHash?: unknown };
  return type === SESSION_SIGNOUT_MESSAGE_TYPE && typeof tokenHash === "string"
    && (tokenHash === ALL_SESSIONS_TOKEN_HASH || /^[a-f0-9]{64}$/.test(tokenHash))
    ? tokenHash
    : null;
}

type SignoutHandler = (userId: string, tokenHash: string) => void;
const handlers = new Set<SignoutHandler>();

/** Close what this process holds for a signed-out cookie. Returns the unsubscribe function. */
export function onSessionSignout(handler: SignoutHandler): () => void {
  handlers.add(handler);
  return () => {
    handlers.delete(handler);
  };
}

/**
 * Hand a bus message to this process's sign-out handlers. True when the
 * message was a sign-out (and so is not a notification to broadcast).
 */
export function deliverSessionSignout(userId: string, message: unknown): boolean {
  const tokenHash = readSessionSignout(message);
  if (!tokenHash) return false;
  for (const handler of [...handlers]) {
    try {
      handler(userId, tokenHash);
    } catch (error) {
      logger.warn("session sign-out handler failed", { error: error instanceof Error ? error.message : String(error) });
    }
  }
  return true;
}
