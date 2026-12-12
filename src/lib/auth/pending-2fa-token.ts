import { randomBytes } from "node:crypto";

import { prisma } from "@/lib/db";
import { AuthError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { decodeBase64Url, signHmacToken, verifyHmacTokenSignature } from "./hmac-token";
import { getSessionIdentity } from "./session-config";
import { captureSessionCredentialBinding, credentialBindingMatches, type SessionCredentialBinding } from "./session-credentials";
import { PENDING_2FA_NONCE_RE, pending2faRevocationKey } from "./session-revocation-key";
import { getSessionSecret } from "./session-secret";
import type { SessionPayload } from "./session-token";

// The password stage creates a separate, short-lived cookie that can only be exchanged once.
const PENDING_2FA_TTL_MS = 5 * 60 * 1000; // 5 minutes

export type Pending2faSessionPayload = SessionPayload & {
  remember?: boolean;
};

type Pending2faPayload = Pending2faSessionPayload & {
  pending2fa: true;
  nonce: string;
  cfp: string;
  sep: number;
};

export async function createPending2faToken(payload: Pending2faSessionPayload, options: {
  credentialBinding?: SessionCredentialBinding;
} = {}): Promise<string> {
  const user = await prisma.user.findUnique({
    where: { id: payload.userId },
    select: { passwordHash: true, sessionEpoch: true, status: true },
  });
  if (!user || user.status === "DISABLED"
    || (options.credentialBinding && !credentialBindingMatches(options.credentialBinding, user))) {
    throw new AuthError(t("backend.auth.sessionCredentialsChanged"));
  }
  const binding = captureSessionCredentialBinding(user);
  const now = Date.now();
  const nonce = randomBytes(16).toString("hex");
  const { issuer, audience } = getSessionIdentity();
  const envelope: Pending2faPayload & { iss: string; aud: string; iat: number; exp: number } = {
    ...payload,
    pending2fa: true,
    nonce,
    cfp: binding.fingerprint,
    sep: binding.epoch,
    iss: issuer,
    aud: `${audience}-pending-2fa`,
    iat: now,
    exp: now + PENDING_2FA_TTL_MS,
  };
  return signHmacToken(envelope, getSessionSecret());
}

/**
 * The signed, unexpired envelope of a pending second-factor cookie, before any
 * database check; null for anything else (a session cookie included).
 */
function readPending2faEnvelope(token: string): (Pending2faPayload & { iss: string; aud: string; exp: number }) | null {
  const [encodedPayload, providedSignature, extra] = token.split(".", 3);
  if (!encodedPayload || !providedSignature || extra !== undefined) return null;
  if (!verifyHmacTokenSignature(encodedPayload, providedSignature, getSessionSecret())) return null;

  let payload: Pending2faPayload & { iss: string; aud: string; exp: number };
  try {
    payload = JSON.parse(decodeBase64Url(encodedPayload));
  } catch {
    return null;
  }
  if (!payload || typeof payload.userId !== "string") return null;
  const { issuer, audience } = getSessionIdentity();
  if (payload.iss !== issuer || payload.aud !== `${audience}-pending-2fa`) return null;
  if (!Number.isFinite(payload.exp) || payload.exp <= Date.now()) return null;
  if (payload.pending2fa !== true) return null;
  // Every challenge is tracked by its nonce until it expires (see
  // revokePending2faToken and createSessionToken): one without a well-formed
  // nonce could be neither cancelled nor spent, so it is not accepted at all.
  if (typeof payload.nonce !== "string" || !PENDING_2FA_NONCE_RE.test(payload.nonce)) return null;
  return payload;
}

/**
 * When a pending second-factor challenge stops being exchangeable (ms since the epoch), read from its signed
 * envelope; null when the token is not a live challenge or cannot be read. The verification page counts down to
 * it, so a challenge that ran out is said as such instead of refusing the next code typed.
 */
export function pending2faExpiresAt(token: string): number | null {
  try {
    return readPending2faEnvelope(token)?.exp ?? null;
  } catch {
    return null;
  }
}

export async function verifyPending2faToken(token: string): Promise<(Pending2faSessionPayload & {
  credentialBinding: SessionCredentialBinding;
}) | null> {
  const payload = readPending2faEnvelope(token);
  if (!payload) return null;
  // Pre-binding pending cookies expire within five minutes. Fail closed so
  // a password reset or "sign out everywhere" also retires that login stage.
  if (typeof payload.cfp !== "string" || !Number.isSafeInteger(payload.sep)) return null;
  const credentialBinding: SessionCredentialBinding = {
    fingerprint: payload.cfp,
    epoch: payload.sep,
    pendingChallenge: { nonce: payload.nonce, expiresAt: payload.exp },
  };
  const [user, spent] = await Promise.all([
    prisma.user.findUnique({
      where: { id: payload.userId },
      select: { passwordHash: true, sessionEpoch: true, status: true },
    }),
    // Cancelled on sign-out, or already exchanged for a session.
    prisma.revokedSession.findUnique({
      where: { sid: pending2faRevocationKey(payload.nonce) },
      select: { sid: true },
    }),
  ]);
  if (spent || !credentialBindingMatches(credentialBinding, user)) return null;

  return {
    userId: payload.userId,
    username: payload.username,
    roles: payload.roles,
    mustChangePassword: payload.mustChangePassword,
    currentTeamId: payload.currentTeamId ?? null,
    remember: payload.remember === true,
    credentialBinding,
  };
}

/**
 * Cancel a pending second-factor login for good: clearing its cookie only
 * removes this browser's copy, while the signed challenge itself would stay
 * exchangeable for its remaining five minutes. Recorded in
 * `revoked_session_ids` under its nonce until it expires. Only a genuine,
 * unexpired challenge is recorded; idempotent like {@link revokeSessionToken}.
 * Returns whether the challenge is now cancelled.
 */
export async function revokePending2faToken(token: string): Promise<boolean> {
  const payload = readPending2faEnvelope(token);
  if (!payload) return false;
  await prisma.revokedSession.createMany({
    data: [{ sid: pending2faRevocationKey(payload.nonce), userId: payload.userId, expiresAt: new Date(payload.exp) }],
    skipDuplicates: true,
  });
  return true;
}
