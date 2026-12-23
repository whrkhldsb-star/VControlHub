import type { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { AuthError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { decodeBase64Url, signHmacToken, verifyHmacTokenSignature } from "./hmac-token";
import { resolveSessionPermissions } from "./identity-templates";
import { DEFAULT_ROLE_PERMISSIONS, getPermissionsFromRoles, type RoleKey } from "./rbac";
import { captureSessionCredentialBinding, credentialFingerprint, type SessionCredentialBinding } from "./session-credentials";
import { hasSessionId } from "./session-revocation-key";
import { getSessionSecret } from "./session-secret";
import { readSessionEnvelope, type SessionPayload, type SessionTokenEnvelope } from "./session-token";
import { noteSessionUse, type SessionSeenFrom } from "./session-use";

export { HOST_COOKIE_PREFIX, hostPrefixedCookieName } from "./cookie-prefix";
export {
  createPending2faToken,
  pending2faExpiresAt,
  revokePending2faToken,
  verifyPending2faToken,
  type Pending2faSessionPayload,
} from "./pending-2fa-token";
export {
  getConfiguredSessionTtlSeconds,
  getPending2faCookieName,
  getSessionCookieName,
  getSessionTtlSeconds,
} from "./session-config";
export {
  bumpUserSessionEpoch,
  captureSessionCredentialBinding,
  countActiveApiTokens,
  revokeUserApiTokens,
  type SessionCredentialBinding,
} from "./session-credentials";
export { createSessionToken, getSessionSigningSecret, sessionTokenExpiresAt, type SessionPayload } from "./session-token";

/** What `verifySessionToken` proved about one cookie, kept for later re-checks. */
type VerifiedSessionBinding = SessionCredentialBinding & {
  expiresAt: number;
  /** The sign-in's `revoked_session_ids` key: the cookie's `sid`. */
  revocationKey: string;
  /** When the cookie was minted (epoch ms): the sign-in time of a device first seen after it. */
  signedInAt: number;
  userId: string;
  recoveryGraceUntil?: number;
};

// Keep the credential proof server-side and out of serialized session props.
// The same session object flows from the API guard to its handler.
const verifiedSessionBindings = new WeakMap<SessionPayload, VerifiedSessionBinding>();

export function verifiedSessionExpiresAt(session: SessionPayload): number | undefined {
  return verifiedSessionBindings.get(session)?.expiresAt;
}

/** The verified cookie's sign-in: its revocation key and when it was minted; undefined for any other session. */
export function verifiedSessionSignIn(session: SessionPayload): { sid: string; signedInAt: number } | undefined {
  const binding = verifiedSessionBindings.get(session);
  return binding && binding.userId === session.userId ? { sid: binding.revocationKey, signedInAt: binding.signedInAt } : undefined;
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

/** Change only this cookie's customer while preserving its original expiry. */
export async function reissueSessionForTeam(token: string, teamId: string | null): Promise<{ token: string; maxAge: number }> {
  await verifySessionToken(token);
  const [encodedPayload] = token.split(".");
  if (!encodedPayload) throw new AuthError(apiCopy("apiCopy.invalid.session.token.format.ab35c21d"));
  const envelope = JSON.parse(decodeBase64Url(encodedPayload)) as SessionTokenEnvelope;
  const maxAge = Math.max(1, Math.ceil((envelope.exp - Date.now()) / 1000));
  return {
    token: signHmacToken({ ...envelope, currentTeamId: teamId }, getSessionSecret()),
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

/**
 * Accept or refuse one session cookie. `seenFrom` (the request's address and browser) notes an accepted cookie
 * in the account's list of signed-in devices, after the decision and without waiting for it (see ./session-use).
 */
export async function verifySessionToken(token: string, seenFrom?: SessionSeenFrom) {
  const payload = readSessionEnvelope(token);
  const revocationKey = payload.sid;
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
  const signedInAt = Number.isFinite(payload.iat) ? payload.iat : Date.now();
  verifiedSessionBindings.set(session, {
    ...captureSessionCredentialBinding(user),
    userId: user.id,
    expiresAt: payload.exp,
    revocationKey,
    signedInAt,
    ...(typeof payload.recoveryGraceUntil === "number" && Number.isFinite(payload.recoveryGraceUntil)
      ? { recoveryGraceUntil: Math.min(payload.recoveryGraceUntil, payload.exp) }
      : {}),
  });
  if (seenFrom) {
    noteSessionUse({ sid: revocationKey, userId: user.id, signedInAt, expiresAt: payload.exp, epoch: user.sessionEpoch ?? 0, ...seenFrom });
  }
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
  if (!hasSessionId(payload)) return false;
  const signIn = { sid: payload.sid, expiresAt: new Date(payload.exp) };
  await revokeSignIns(userId, async () => [signIn]);
  return true;
}

/**
 * Record sign-outs of the account's sign-ins, named by revocation key, under the lock {@link revokeSessionToken}
 * documents. `choose` runs inside that transaction, after the lock, and names the sign-ins to revoke (each with
 * the expiry of its cookie); the list of signed-in devices chooses them from its rows there. Returns them.
 */
export async function revokeSignIns<T extends { sid: string; expiresAt: Date }>(
  userId: string,
  choose: (tx: Prisma.TransactionClient) => Promise<T[]>,
): Promise<T[]> {
  return prisma.$transaction(async (tx) => {
    // Update the user row in place (preserving updatedAt) so concurrent
    // SERIALIZABLE readers holding FOR UPDATE OF u (such as system import)
    // fail with 40001 and retry on a fresh snapshot that sees the revocation,
    // while still serializing with READ COMMITTED FOR UPDATE callers.
    await tx.$queryRaw`UPDATE "User" SET "updatedAt" = "updatedAt" WHERE id = ${userId} RETURNING id`;
    const signIns = await choose(tx);
    if (signIns.length > 0) {
      await tx.revokedSession.createMany({
        data: signIns.map(({ sid, expiresAt }) => ({ sid, userId, expiresAt })),
        skipDuplicates: true,
      });
    }
    return signIns;
  });
}
