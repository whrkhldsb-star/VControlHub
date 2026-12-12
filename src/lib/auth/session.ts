import { apiCopy } from "@/lib/i18n/api-copy";
import { createHmac, randomBytes } from "node:crypto";
import type { Prisma } from "@prisma/client";

import { createLogger } from "@/lib/logging";
import { getAppSlug } from "@/lib/settings/app-identity";
import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";
import { AuthError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import type { Permission, RoleKey } from "./rbac";
import { DEFAULT_ROLE_PERMISSIONS, getPermissionsFromRoles } from "./rbac";
import { resolveSessionPermissions } from "./identity-templates";
import { decodeBase64Url, signHmacToken, verifyHmacTokenSignature } from "./hmac-token";
import { HOST_COOKIE_PREFIX, hostPrefixedCookieName } from "./cookie-prefix";
import {
  PENDING_2FA_NONCE_RE,
  SESSION_ID_RE,
  pending2faRevocationKey,
  sessionRevocationKey,
} from "./session-revocation-key";
import { getSessionSecret } from "./session-secret";

const logger = createLogger("auth:session");

const DEFAULT_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const REMEMBER_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const FINAL_CODE_RECOVERY_TTL_MS = 10 * 60_000;

function readPositiveIntEnv(name: string, fallback: number) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function getSessionTtlSeconds(remember = false) {
  const fallback = remember ? REMEMBER_SESSION_TTL_SECONDS : DEFAULT_SESSION_TTL_SECONDS;
  const envName = remember ? "AUTH_REMEMBER_SESSION_TTL_SECONDS" : "AUTH_SESSION_TTL_SECONDS";
  return readPositiveIntEnv(envName, fallback);
}

/**
 * Resolve the effective session TTL honouring (in priority order):
 *   1. Remember-me sessions: the `security.rememberSessionTtlSeconds` runtime
 *      setting (database, then AUTH_REMEMBER_SESSION_TTL_SECONDS, then default).
 *   2. Standard sessions: AUTH_SESSION_TTL_SECONDS, then the admin-configurable
 *      `session.timeout` setting.
 *   3. The hardcoded fallback.
 *
 * This is what makes the "会话超时（秒）" setting in the admin UI actually
 * govern how long a normal login stays valid.
 */
export async function getConfiguredSessionTtlSeconds(remember = false): Promise<number> {
  // "Remember me" sessions take their lifetime from the security policy
  // setting, resolved like every runtime setting (database, then
  // AUTH_REMEMBER_SESSION_TTL_SECONDS, then the default) so the settings page
  // shows the source that actually applies.
  if (!remember && process.env.AUTH_SESSION_TTL_SECONDS?.trim()) {
    return getSessionTtlSeconds(false);
  }
  if (remember) {
    try {
      const { getRuntimeSettingNumber } = await import("@/lib/settings/runtime");
      return await getRuntimeSettingNumber("security.rememberSessionTtlSeconds");
    } catch (error) {
      logger.warn("Failed to read security.rememberSessionTtlSeconds setting, using default remember-me duration", error);
    }
  }
  if (!remember) {
    try {
      const { getSetting } = await import("@/lib/settings/service");
      const raw = await getSetting("session.timeout");
      const parsed = Number(raw);
      if (Number.isInteger(parsed) && parsed > 0) {
        return parsed;
      }
    } catch (error) {
      logger.warn("Failed to read session.timeout setting, using default session duration", error);
    }
  }
  return getSessionTtlSeconds(remember);
}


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

type SessionTokenEnvelope = SessionPayload & {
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
   * signed in. Kept across a customer switch (same sign-in), freshly minted by
   * every login and credential refresh. Missing on pre-upgrade tokens, which
   * are revoked by digest instead — see {@link sessionRevocationKey}.
   */
  sid?: string;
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
function credentialFingerprint(passwordHash: string): string {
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

/** What `verifySessionToken` proved about one cookie, kept for later re-checks. */
type VerifiedSessionBinding = SessionCredentialBinding & {
  expiresAt: number;
  /** The sign-in's `revoked_session_ids` key (see {@link sessionRevocationKey}). */
  revocationKey: string;
  userId: string;
  recoveryGraceUntil?: number;
};

// Keep the credential proof server-side and out of serialized session props.
// The same session object flows from the API guard to its handler.
const verifiedSessionBindings = new WeakMap<SessionPayload, VerifiedSessionBinding>();

export function verifiedSessionExpiresAt(session: SessionPayload): number | undefined {
  return verifiedSessionBindings.get(session)?.expiresAt;
}

export function sessionRecoveryGraceExpiresAt(session: SessionPayload): number | undefined {
  const binding = verifiedSessionBindings.get(session);
  const until = binding?.userId === session.userId ? binding.recoveryGraceUntil : undefined;
  return until && until > Date.now() ? until : undefined;
}

/** Called under the user lock, in the same transaction as the password-proved factor change. */
export async function consumeSessionRecoveryGrace(db: Pick<Prisma.TransactionClient, "revokedSession">, session: SessionPayload): Promise<boolean> {
  const binding = verifiedSessionBindings.get(session);
  if (!binding?.recoveryGraceUntil || binding.userId !== session.userId) return false;
  await assertSessionStillLive(db, session);
  if (binding.recoveryGraceUntil <= Date.now()) return false;
  const claimed = await db.revokedSession.createMany({ data: [{
    sid: `2fa-recovery:${binding.revocationKey}`, userId: binding.userId, expiresAt: new Date(binding.recoveryGraceUntil),
  }], skipDuplicates: true });
  if (claimed.count !== 1) return false;
  if (binding.recoveryGraceUntil <= Date.now()) throw new AuthError(t("backend.auth.sessionCredentialsChanged"));
  return true;
}

/**
 * Re-check, inside a write transaction that already holds the account's user
 * row lock, that the cookie behind `session` has neither expired nor been
 * signed out since it was verified. `revokeSessionToken` records a sign-out
 * under a share lock on that row, so a read-committed writer holding it (API
 * token issuance) either commits before the sign-out or sees it; a
 * serializable writer (a configuration import) sees every sign-out committed
 * before its snapshot, and re-checks on each retry.
 */
export async function assertSessionStillLive(
  db: Pick<Prisma.TransactionClient, "revokedSession">,
  session: SessionPayload,
): Promise<void> {
  const binding = verifiedSessionBindings.get(session);
  if (!binding || binding.userId !== session.userId || !Number.isFinite(binding.expiresAt) || binding.expiresAt <= Date.now()) {
    throw new AuthError(t("backend.auth.sessionCredentialsChanged"));
  }
  const revoked = await db.revokedSession.findUnique({
    where: { sid: binding.revocationKey },
    select: { sid: true },
  });
  if (revoked || binding.expiresAt <= Date.now()) throw new AuthError(t("backend.auth.sessionCredentialsChanged"));
}

export function assertSessionCredentialBinding(
  session: SessionPayload,
  user: { passwordHash: string; sessionEpoch: number },
): void {
  const binding = verifiedSessionBindings.get(session);
  if (!binding || binding.userId !== session.userId || binding.fingerprint !== credentialFingerprint(user.passwordHash)
    || binding.epoch !== user.sessionEpoch) {
    throw new AuthError(t("backend.auth.sessionCredentialsChanged"));
  }
}

export function captureSessionCredentialBinding(user: {
  passwordHash: string;
  sessionEpoch: number;
}): SessionCredentialBinding {
  return { fingerprint: credentialFingerprint(user.passwordHash), epoch: user.sessionEpoch ?? 0 };
}

function credentialBindingMatches(
  binding: SessionCredentialBinding,
  user: { passwordHash: string; sessionEpoch: number; status: string } | null,
): boolean {
  return Boolean(user && user.status !== "DISABLED"
    && binding.fingerprint === credentialFingerprint(user.passwordHash)
    && binding.epoch === (user.sessionEpoch ?? 0));
}

export { HOST_COOKIE_PREFIX, hostPrefixedCookieName };

export function getSessionCookieName() {
  return config.auth.sessionCookieName || `${getAppSlug()}_session`;
}

export function getSessionCookieNameForWrite(isHttps: boolean): string {
  const base = getSessionCookieName();
  if (config.auth.sessionCookieName) return base;
  return hostPrefixedCookieName(base, isHttps);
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

function getSessionIdentity() {
  const appSlug = getAppSlug();
  const issuer = config.auth.sessionIssuer || appSlug;
  const audience = config.auth.sessionAudience || `${appSlug}-console`;
  return { issuer, audience };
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
    sid: newSessionId(),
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

/** Change only this cookie's customer while preserving its original expiry. */
export async function reissueSessionForTeam(token: string, teamId: string | null): Promise<{ token: string; maxAge: number }> {
  await verifySessionToken(token);
  const [encodedPayload] = token.split(".");
  if (!encodedPayload) throw new AuthError(apiCopy("apiCopy.invalid.session.token.format.ab35c21d"));
  const envelope = JSON.parse(decodeBase64Url(encodedPayload)) as SessionTokenEnvelope;
  const maxAge = Math.max(1, Math.ceil((envelope.exp - Date.now()) / 1000));
  return {
    token: signHmacToken({ ...envelope, currentTeamId: teamId, sid: sessionRevocationKey(envelope, token) }, getSessionSecret()),
    maxAge,
  };
}

type LiveSessionRow = {
  id: string; username: string; status: string; mustChangePassword: boolean;
  sessionEpoch: number; passwordHash: string; roleKeys: string[];
  memberTeamId: string | null; identityPermissions: string[] | null;
  selectedTeamId: string | null; revoked: boolean;
};

type LiveRead = {
  input: [userId: string, selectedTeamId: string | null, sid: string];
  resolve: (row: LiveSessionRow | undefined) => void;
  reject: (error: unknown) => void;
};
let pendingReads: LiveRead[] | undefined;
const MAX_SESSION_READ_BATCH = 64;

async function dispatchLiveReads(reads: LiveRead[]) {
  try {
    // One row per input, including missing users. Ordinality keeps different cookies
    // of the same account (their selected team and revocation status) independent.
    const rows = await prisma.$queryRaw<LiveSessionRow[]>`
      SELECT u.id, u.username, u.status::text, u."mustChangePassword", u."sessionEpoch", u."passwordHash",
             ARRAY(SELECT r.key FROM "UserRole" ur JOIN "Role" r ON r.id = ur."roleId"
                   WHERE ur."userId" = u.id ORDER BY r.key) AS "roleKeys",
             member.id AS "memberTeamId", tpl.permissions AS "identityPermissions", selected.id AS "selectedTeamId",
             EXISTS(SELECT FROM revoked_session_ids v WHERE v.sid = (q.input->>2)) AS revoked
      FROM jsonb_array_elements(${JSON.stringify(reads.map(read => read.input))}::jsonb) WITH ORDINALITY AS q(input, pos)
      LEFT JOIN "User" u ON u.id = (q.input->>0)
      LEFT JOIN team_members m ON m."userId" = u.id
      LEFT JOIN teams member ON member.id = m."teamId" AND member."deletedAt" IS NULL
      LEFT JOIN identity_templates tpl ON member.id IS NOT NULL AND tpl.id = m."identityTemplateId"
      LEFT JOIN teams selected ON selected.id = (q.input->>1) AND selected."deletedAt" IS NULL
      ORDER BY q.pos`;
    for (const [index, read] of reads.entries()) {
      const row = rows[index];
      read.resolve(row?.id === read.input[0] ? row : undefined);
    }
  } catch (error) {
    for (const read of reads) read.reject(error);
  }
}

/** Concurrent polls share the cost of a fresh statement, never an authorization result.
 * Remove the batch before issuing SQL: a later verification cannot join an older snapshot. */
function readLiveSession(userId: string, selectedTeamId: string | null, sid: string) {
  return new Promise<LiveSessionRow | undefined>((resolve, reject) => {
    if (!pendingReads) {
      const batch: LiveRead[] = [];
      pendingReads = batch;
      queueMicrotask(() => {
        if (pendingReads === batch) pendingReads = undefined;
        void dispatchLiveReads(batch);
      });
    }
    pendingReads.push({ input: [userId, selectedTeamId, sid], resolve, reject });
    if (pendingReads.length === MAX_SESSION_READ_BATCH) pendingReads = undefined;
  });
}

export async function verifySessionToken(token: string) {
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

  if (payload.sid !== undefined && (typeof payload.sid !== "string" || !SESSION_ID_RE.test(payload.sid))) {
    throw new AuthError(apiCopy("apiCopy.invalid.session.token.format.ab35c21d"));
  }
  const revocationKey = sessionRevocationKey(payload, token);

 const user = await readLiveSession(payload.userId, payload.currentTeamId ?? null, revocationKey);

 if (!user || user.status === "DISABLED") {
   throw new AuthError(apiCopy("apiCopy.session.user.is.disabled.or.no.longer.exists.6b046fab"));
 }

 if (user.revoked) {
   throw new AuthError(t("backend.auth.sessionCredentialsChanged"));
 }

 // Reject a session minted against a password that has since been replaced.
 // Fails closed on a missing `cfp`: tokens issued before this check existed
 // carry no fingerprint, and honouring them would keep the hole open for the
 // rest of their TTL. The visible effect is a one-time re-login on upgrade.
 if (payload.cfp !== credentialFingerprint(user.passwordHash)) {
   throw new AuthError(t("backend.auth.sessionCredentialsChanged"));
 }

 // Same fail-closed check for the revocation epoch. Unlike `cfp`, a missing
 // `sep` maps to the column default (0) rather than rejecting: every existing
 // user row starts at 0, so pre-epoch tokens stay valid and the upgrade is
 // invisible. The first `bumpUserSessionEpoch` retires them all at once.
 // (`user.sessionEpoch ?? 0` only smooths partial rows — the column itself
 // is NOT NULL DEFAULT 0 after the migration.)
 if ((payload.sep ?? 0) !== (user.sessionEpoch ?? 0)) {
   throw new AuthError(t("backend.auth.sessionCredentialsChanged"));
 }

 const roles = user.roleKeys.filter(
   (key): key is RoleKey => Object.hasOwn(DEFAULT_ROLE_PERMISSIONS, key),
 );
 const accountPermissions = getPermissionsFromRoles(roles);

 const isAdmin = roles.includes("admin");
 // Only a current administrator may follow the signed cookie's selected team.
 const currentTeamId = isAdmin ? user.selectedTeamId : user.memberTeamId;
 const permissions = resolveSessionPermissions({
   roles,
   accountPermissions,
   identityPermissions: !isAdmin && user.memberTeamId ? user.identityPermissions : null,
 });

 const session = {
 userId: user.id,
 username: user.username,
 roles,
 permissions,
 mustChangePassword: user.mustChangePassword,
 currentTeamId,
 } satisfies SessionPayload;
 verifiedSessionBindings.set(session, { ...captureSessionCredentialBinding(user), userId: user.id, expiresAt: payload.exp, revocationKey,
    ...(payload.sid && typeof payload.recoveryGraceUntil === "number" && Number.isFinite(payload.recoveryGraceUntil)
      ? { recoveryGraceUntil: Math.min(payload.recoveryGraceUntil, payload.exp) } : {}) });
 return session;
}

/**
 * Durably sign out this one session cookie: every later verification of it
 * (or of a customer-switched copy of the same sign-in) fails on every
 * instance, across restarts, until it would have expired anyway. Other devices
 * of the account are untouched, unlike {@link bumpUserSessionEpoch}.
 *
 * Only a correctly signed, unexpired cookie of `userId` is recorded, so a
 * forged value cannot fill the table. Idempotent: a concurrent double sign-out
 * of the same cookie is a no-op, not a unique-violation. Returns whether a
 * revocation was recorded (or already existed).
 *
 * Recorded under a share lock on the account's user row: a credential-bound
 * write still in flight for this cookie (an API token being issued, see
 * {@link assertSessionStillLive}) holds that row and either commits first or
 * reads this revocation — it never succeeds after the sign-out returned.
 */
export async function revokeSessionToken(token: string, userId: string): Promise<boolean> {
  const [encodedPayload, signature, extra] = token.split(".", 3);
  if (!encodedPayload || !signature || extra !== undefined || !verifyHmacTokenSignature(encodedPayload, signature, getSessionSecret())) {
    return false;
  }
  let payload: { userId?: unknown; exp?: unknown; sid?: unknown };
  try {
    payload = JSON.parse(decodeBase64Url(encodedPayload)) as typeof payload;
  } catch {
    return false;
  }
  if (!payload || payload.userId !== userId) return false;
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || payload.exp <= Date.now()) return false;
  if (payload.sid !== undefined && (typeof payload.sid !== "string" || !SESSION_ID_RE.test(payload.sid))) return false;
  const revocation = {
    sid: sessionRevocationKey({ sid: payload.sid as string | undefined }, token),
    userId,
    expiresAt: new Date(payload.exp),
  };
  await prisma.$transaction(async (tx) => {
    // Update the user row in place (preserving updatedAt) so concurrent
    // SERIALIZABLE readers holding FOR UPDATE OF u (such as system import)
    // fail with 40001 and retry on a fresh snapshot that sees the revocation,
    // while still serializing with READ COMMITTED FOR UPDATE callers.
    await tx.$queryRaw`UPDATE "User" SET "updatedAt" = "updatedAt" WHERE id = ${userId} RETURNING id`;
    await tx.revokedSession.createMany({ data: [revocation], skipDuplicates: true });
  });
  return true;
}

// ─────────────────────────────────────────────────────────────
// Pending 2FA Token
// ─────────────────────────────────────────────────────────────
// When a user with 2FA enabled passes the password check, we
// create a short-lived "pending 2FA" token instead of a full
// session. This token is stored in a separate cookie and can
// only be exchanged for a real session after TOTP verification.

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

export function getPending2faCookieName() {
  return `${getAppSlug()}_pending_2fa`;
}

export function getPending2faCookieNameForWrite(isHttps: boolean): string {
  return hostPrefixedCookieName(getPending2faCookieName(), isHttps);
}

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
