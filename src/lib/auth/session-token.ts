import { randomBytes } from "node:crypto";
import type { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { AuthError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { decodeBase64Url, signHmacToken, verifyHmacTokenSignature } from "./hmac-token";
import type { Permission, RoleKey } from "./rbac";
import { getConfiguredSessionTtlSeconds, getSessionIdentity } from "./session-config";
import { credentialBindingMatches, credentialFingerprint, type SessionCredentialBinding } from "./session-credentials";
import { hasSessionId, pending2faRevocationKey, SESSION_ID_RE } from "./session-revocation-key";
import { getSessionSecret } from "./session-secret";

const FINAL_CODE_RECOVERY_TTL_MS = 10 * 60_000;

export type SessionPayload = {
  userId: string;
  username: string;
  roles: RoleKey[];
  mustChangePassword: boolean;
  /**
   * Active customer. A customer account is always in its own customer; a
   * platform administrator follows its selection, and null means "all customers".
   */
  currentTeamId: string | null;
  /**
   * Effective permissions of the session. Resolved from the database on every
   * cookie-session verification (admin role, or the customer identity template, see
   * `identity-templates.ts`) and from the token's grant list for API-token
   * sessions. Never serialised into the session cookie: a revoked grant must
   * stop working on the next request, not when the cookie expires.
   */
  permissions?: Permission[];
};

export type SessionTokenEnvelope = SessionPayload & {
  iss: string;
  aud: string;
  iat: number;
  exp: number;
  /**
   * Fingerprint of the credential this session was minted against. See
   * {@link credentialFingerprint} — this is what makes a password change
   * invalidate every other session of that account.
   */
  cfp?: string;
  /**
   * Session-revocation epoch (`User.sessionEpoch`) at mint time. Advancing the
   * column (2FA enable/disable, "sign out everywhere") invalidates every token
   * carrying an older epoch. Missing on pre-epoch tokens and read as 0, which
   * matches the column default, so the upgrade does not force a mass re-login.
   */
  sep?: number;
  /**
   * Per-sign-in session id (22 base64url chars). Signing out one device
   * records it in `revoked_session_ids`, so that cookie stops verifying on
   * every instance and across restarts while the account's other devices stay
   * signed in. Kept across a customer switch and the re-mint after a password or
   * two-factor change (same sign-in: one device stays one entry of the account's
   * list of signed-in devices, and signing it out ends both copies), freshly
   * minted by every login. A cookie without one is refused.
   */
  sid: string;
  /** Only a sign-in that spent the final recovery code receives this signed grant. */
  recoveryGraceUntil?: number;
};

function newSessionId(): string {
  return randomBytes(16).toString("base64url");
}

/**
 * The raw HMAC key behind every session-scoped token. Exported so sibling
 * token helpers (e.g. two-factor-enrollment) derive their own audience key from
 * the same root instead of introducing a second secret to configure.
 */
export function getSessionSigningSecret(): string {
  return getSessionSecret();
}

export async function createSessionToken(payload: SessionPayload, options: {
  remember?: boolean;
  credentialBinding?: SessionCredentialBinding;
  /** The TTL already resolved before opening the second-factor exchange transaction. */
  ttlSeconds?: number;
  lastRecoveryCode?: boolean;
  /**
   * Keep this expiry (epoch ms) instead of starting a new lifetime: a cookie
   * re-minted after a password or 2FA change belongs to the same sign-in.
   * Never later than a remember-me lifetime from now.
   */
  expiresAt?: number | null;
  /**
   * Keep this sign-in's revocation identity (the verified cookie's `sid`) in a
   * cookie re-minted after a password or two-factor change. A login never passes it.
   */
  sessionId?: string;
} = {}, db: Pick<Prisma.TransactionClient, "user" | "revokedSession"> = prisma) {
  const now = Date.now();
  // Credential refreshes inherit the lifetime of the session that authorized the change.
  const expiresAt = options.credentialBinding?.expiresAt ?? options.expiresAt;
  const ttlMs = expiresAt !== undefined
    ? Math.min((expiresAt ?? now) - now, (await getConfiguredSessionTtlSeconds(true)) * 1000)
    : (options.ttlSeconds ?? await getConfiguredSessionTtlSeconds(options.remember === true)) * 1000;
  const { issuer, audience } = getSessionIdentity();
  // Read here rather than taking it as a parameter so every existing call site
  // keeps working unchanged. This runs once per login, not per request.
  const credentialOwner = await db.user.findUnique({
    where: { id: payload.userId },
    select: { passwordHash: true, sessionEpoch: true, status: true },
  });
  // Never turn proof of an old password/second factor into a session bound to
  // newer credentials when a reset or revocation races this login.
  if (options.credentialBinding && !credentialBindingMatches(options.credentialBinding, credentialOwner)) {
    throw new AuthError(t("backend.auth.sessionCredentialsChanged"));
  }
  // A second-factor login spends its password stage here, atomically: the
  // primary key admits one claim, so a copied pending cookie (or a second
  // request racing this one) cannot mint another session, and a challenge the
  // user cancelled on sign-out cannot mint the first.
  const challenge = options.credentialBinding?.pendingChallenge;
  if (challenge) {
    const claimed = await db.revokedSession.createMany({
      data: [{ sid: pending2faRevocationKey(challenge.nonce), userId: payload.userId, expiresAt: new Date(challenge.expiresAt) }],
      skipDuplicates: true,
    });
    if (claimed.count !== 1 || challenge.expiresAt <= Date.now()) throw new AuthError(t("backend.auth.sessionCredentialsChanged"));
  }
  const envelope: SessionTokenEnvelope = {
    userId: payload.userId,
    username: payload.username,
    roles: payload.roles,
    mustChangePassword: payload.mustChangePassword,
    currentTeamId: payload.currentTeamId,
    iss: issuer,
    aud: audience,
    iat: now,
    exp: now + ttlMs,
    ...(credentialOwner ? { cfp: credentialFingerprint(credentialOwner.passwordHash) } : {}),
    sep: credentialOwner?.sessionEpoch ?? 0,
    sid: options.sessionId && !challenge && SESSION_ID_RE.test(options.sessionId) ? options.sessionId : newSessionId(),
    ...(challenge && options.lastRecoveryCode ? { recoveryGraceUntil: now + Math.min(ttlMs, FINAL_CODE_RECOVERY_TTL_MS) } : {}),
  };

  return signHmacToken(envelope, getSessionSecret());
}

/**
 * When a session cookie expires (epoch ms), read from its signed envelope for
 * callers that already authenticated this very cookie and re-mint it.
 */
export function sessionTokenExpiresAt(token: string | null | undefined): number | null {
  const [encodedPayload, signature, extra] = (token ?? "").split(".", 3);
  if (extra !== undefined) return null;
  if (!encodedPayload || !signature || !verifyHmacTokenSignature(encodedPayload, signature, getSessionSecret())) return null;
  try {
    const exp = (JSON.parse(decodeBase64Url(encodedPayload)) as { exp?: unknown }).exp;
    return typeof exp === "number" && Number.isFinite(exp) ? exp : null;
  } catch {
    return null;
  }
}

/** Authenticate the signed envelope before consulting the live account and revocation state. */
export function readSessionEnvelope(token: string): SessionTokenEnvelope {
  const [encodedPayload, providedSignature, extra] = token.split(".", 3);

  if (!encodedPayload || !providedSignature || extra !== undefined) {
    throw new AuthError(apiCopy("apiCopy.invalid.session.token.format.ab35c21d"));
  }

  if (!verifyHmacTokenSignature(encodedPayload, providedSignature, getSessionSecret())) {
    throw new AuthError(apiCopy("apiCopy.invalid.session.token.signature.6f87b99a"));
  }

  const payload = JSON.parse(decodeBase64Url(encodedPayload)) as SessionTokenEnvelope & {
    pending2fa?: boolean;
  };

  const { issuer, audience } = getSessionIdentity();
  if (payload.iss !== issuer || payload.aud !== audience) {
    throw new AuthError(apiCopy("apiCopy.invalid.session.token.audience.e137b2d8"));
  }

  // Pending-2FA tokens must never authenticate as a full session. They share the
  // same HMAC secret historically; aud split + this flag check block cookie swap.
  if (payload.pending2fa === true) {
    throw new AuthError(apiCopy("apiCopy.pending.2fa.token.is.not.a.session.712ea82f"));
  }

  if (!Number.isFinite(payload.exp) || payload.exp <= Date.now()) {
    throw new AuthError(apiCopy("apiCopy.session.token.expired.f1044201"));
  }

  if (!hasSessionId(payload)) {
    throw new AuthError(apiCopy("apiCopy.invalid.session.token.format.ab35c21d"));
  }
  return payload;
}
