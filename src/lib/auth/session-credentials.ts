import { createHmac } from "node:crypto";
import type { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { getSessionSecret } from "./session-secret";

/**
 * Bind a session to the password it was issued against.
 *
 * Sessions are stateless cookies, so changing a password used to leave every
 * previously-issued cookie working until its own expiry — up to 30 days for a
 * "remember me" login. That is the wrong behaviour for the single most common
 * reason people change a password: they believe someone else has their old one.
 *
 * The fingerprint is an HMAC of the stored password hash, so a password change
 * (which rewrites `passwordHash`) changes it and every cookie carrying the old
 * value stops verifying. It is an HMAC rather than the hash itself so a leaked
 * cookie never carries anything derived from the credential in the clear, and it
 * is truncated because it only has to detect change, not resist preimage.
 *
 * Deliberately derived, not stored: this needs no column and no migration, and
 * `verifySessionToken` already reads the user row on every request, so checking
 * it costs one more selected field and no extra query.
 */
export function credentialFingerprint(passwordHash: string): string {
  return createHmac("sha256", getSessionSecret())
    .update(`session-credential:${passwordHash}`)
    .digest("base64url")
    .slice(0, 22);
}

/** The credential state actually proved by a login, before asynchronous work. */
export type SessionCredentialBinding = {
  fingerprint: string;
  epoch: number;
  expiresAt?: number;
  /**
   * The password stage this proof came from, when it is a pending second
   * factor: minting the full session consumes it (see {@link createSessionToken}),
   * so one challenge — or a copy of its cookie — signs in at most once.
   */
  pendingChallenge?: { nonce: string; expiresAt: number };
};

export function captureSessionCredentialBinding(user: {
  passwordHash: string;
  sessionEpoch: number;
}): SessionCredentialBinding {
  return { fingerprint: credentialFingerprint(user.passwordHash), epoch: user.sessionEpoch ?? 0 };
}

export function credentialBindingMatches(
  binding: SessionCredentialBinding,
  user: { passwordHash: string; sessionEpoch: number; status: string } | null,
): boolean {
  return Boolean(user && user.status !== "DISABLED"
    && binding.fingerprint === credentialFingerprint(user.passwordHash)
    && binding.epoch === (user.sessionEpoch ?? 0));
}

/**
 * Advance the account's session-revocation epoch. Every session token minted
 * against an older epoch stops verifying on its next request — the "sign out
 * everywhere" primitive, and the hook 2FA enable/disable uses so a cookie
 * stolen before 2FA cannot outlive the upgrade.
 */
export async function bumpUserSessionEpoch(userId: string): Promise<{ revokedApiTokens: number }> {
  return prisma.$transaction(async tx => {
    await tx.user.update({ where: { id: userId }, data: { sessionEpoch: { increment: 1 } } });
    return { revokedApiTokens: await revokeUserApiTokens(tx, userId) };
  });
}

/**
 * Revoke every API token the account created and say how many that were. The callers report the number (in
 * their response and in the audit log): revoking them without a word broke the owner's automation with
 * nothing to trace it back to.
 */
export async function revokeUserApiTokens(db: Pick<Prisma.TransactionClient, "apiToken">, userId: string): Promise<number> {
  const revoked = await db.apiToken.updateMany({
    where: { createdBy: userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  return revoked?.count ?? 0;
}

/** API tokens of the account that work right now: what a "sign out everywhere" or a 2FA change will revoke. */
export function countActiveApiTokens(userId: string): Promise<number> {
  const now = new Date();
  return prisma.apiToken.count({
    where: { createdBy: userId, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
  });
}
