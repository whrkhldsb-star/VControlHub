/**
 * Retention for `revoked_session_ids`, and for `user_sessions` (the list of signed-in devices), whose rows go
 * at the same time.
 *
 * A revocation only has to outlive the cookie it names: once that cookie's own
 * `exp` has passed, `verifySessionToken` rejects it as expired without
 * consulting the table. The grace period covers clock skew between the
 * instance running this sweep and the instances still verifying cookies.
 * A device row of an expired sign-in lists nothing any more, and one whose
 * account is gone never will.
 */
import { prisma } from "@/lib/db";

export const REVOCATION_PRUNE_GRACE_MS = 60 * 60_000;

/** Delete revocations and device rows whose session expired more than the grace period ago, and device rows of deleted accounts. */
export async function pruneExpiredRevokedSessions(now = new Date()): Promise<{ count: number; devices: number }> {
  const cutoff = new Date(now.getTime() - REVOCATION_PRUNE_GRACE_MS);
  const { count } = await prisma.revokedSession.deleteMany({
    where: { expiresAt: { lt: cutoff } },
  });
  const devices = await prisma.$executeRaw`
    DELETE FROM user_sessions s
    WHERE s."expiresAt" < ${cutoff} OR NOT EXISTS (SELECT FROM "User" u WHERE u.id = s."userId")`;
  return { count, devices };
}
