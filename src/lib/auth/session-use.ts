/**
 * The write side of the account's list of signed-in devices (`user_sessions`, read in ./user-sessions).
 *
 * A row is information, never authority: `verifySessionToken` decides first, exactly as without the table, and
 * only an accepted cookie is noted here, without awaiting anything. A missing row, a failed write or a slow table
 * therefore never refuses, delays or ends a request. Writes are rare: at most one per sign-in and
 * {@link SESSION_USE_WRITE_INTERVAL_MS} in this process, and the statement itself is a compare-and-set on the
 * stored time, so processes that note the same sign-in at the same moment land one write between them. Only a
 * re-minted cookie of the same sign-in (a password or two-factor change advanced its epoch) writes at once, so the
 * device stays in the list.
 *
 * A leaf module: `session.ts` calls it, and the terminal gateway bundles `session.ts` (no Next.js imports here).
 */
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";

const logger = createLogger("auth:session-use");

export const SESSION_USE_WRITE_INTERVAL_MS = 5 * 60_000;
/** After a failed write: soon enough for the list, and not with every request while the table cannot be written. */
const FAILED_WRITE_RETRY_MS = 30_000;
/** Sign-ins remembered per process; the oldest are forgotten first (a forgotten one only writes a little early). */
const MAX_REMEMBERED_SIGN_INS = 10_000;
/** Writes waiting on the table at once: a stalled table holds at most this many pooled connections. */
const MAX_WRITES_IN_FLIGHT = 2;
export const MAX_USER_AGENT_LENGTH = 512;

/** Where a request came from, as the device list shows it. */
export type SessionSeenFrom = { ip: string | null; userAgent: string | null };

/** One accepted use of a sign-in. Times in epoch milliseconds, from its verified cookie. */
export type SessionUse = SessionSeenFrom & {
  sid: string;
  userId: string;
  signedInAt: number;
  expiresAt: number;
  epoch: number;
};

const lastWrites = new Map<string, { at: number; epoch: number }>();
let writesInFlight = 0;

/** Cut a header to what a row keeps; control characters (PostgreSQL text cannot hold U+0000) become spaces. */
export function storedUserAgent(userAgent: string | null | undefined): string | null {
  const text = (userAgent ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, MAX_USER_AGENT_LENGTH);
  return text || null;
}

/**
 * Note that an accepted cookie was used. Never throws and never waits: the write runs on its own, and its failure
 * is logged, not reported. Skipped while the last write for this sign-in is recent, or while the table is slow.
 */
export function noteSessionUse(use: SessionUse, now = Date.now()): void {
  try {
    const last = lastWrites.get(use.sid);
    if (last && now - last.at < SESSION_USE_WRITE_INTERVAL_MS && last.epoch >= use.epoch) return;
    if (writesInFlight >= MAX_WRITES_IN_FLIGHT) return;
    lastWrites.delete(use.sid);
    lastWrites.set(use.sid, { at: now, epoch: use.epoch });
    if (lastWrites.size > MAX_REMEMBERED_SIGN_INS) lastWrites.delete(lastWrites.keys().next().value!);
    writesInFlight++;
    void writeSessionUse(use, now)
      .catch((error: unknown) => {
        lastWrites.set(use.sid, { at: now - SESSION_USE_WRITE_INTERVAL_MS + FAILED_WRITE_RETRY_MS, epoch: use.epoch });
        logger.warn("signed-in device not recorded", { error: error instanceof Error ? error.message : String(error) });
      })
      .finally(() => { writesInFlight--; });
  } catch (error) {
    logger.warn("signed-in device not recorded", { error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * The write itself. The first use of a sign-in makes its row (a cookie from before the table existed included: its
 * sign-in time is the cookie's own); a later one moves "last seen", the address and the browser on, but only when
 * the stored time is a whole interval old, or when the cookie carries a later epoch than the row (it was re-minted
 * after a password or two-factor change). The epoch never goes back, and a row stays its account's. Returns
 * whether a row was written.
 */
export async function writeSessionUse(use: SessionUse, now = Date.now()): Promise<boolean> {
  const seenAt = new Date(now);
  const staleBefore = new Date(now - SESSION_USE_WRITE_INTERVAL_MS);
  const written = await prisma.$executeRaw`
    INSERT INTO user_sessions (sid, "userId", "signedInAt", "lastSeenAt", "expiresAt", epoch, ip, "userAgent")
    VALUES (${use.sid}, ${use.userId}, ${new Date(Math.min(use.signedInAt, now))}, ${seenAt}, ${new Date(use.expiresAt)},
            ${use.epoch}, ${use.ip}, ${storedUserAgent(use.userAgent)})
    ON CONFLICT (sid) DO UPDATE SET
      "lastSeenAt" = EXCLUDED."lastSeenAt",
      ip = EXCLUDED.ip,
      "userAgent" = EXCLUDED."userAgent",
      "expiresAt" = CASE WHEN EXCLUDED.epoch > user_sessions.epoch THEN EXCLUDED."expiresAt" ELSE user_sessions."expiresAt" END,
      epoch = GREATEST(user_sessions.epoch, EXCLUDED.epoch)
    WHERE user_sessions."userId" = EXCLUDED."userId"
      AND (user_sessions."lastSeenAt" <= ${staleBefore} OR user_sessions.epoch < EXCLUDED.epoch)`;
  return written === 1;
}
