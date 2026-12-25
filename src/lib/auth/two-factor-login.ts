import { auditSystemAction, auditUserAction } from "./audit-log";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";
import { clearLoginFailureAsync, isAccountLockedAsync, settleLoginAttemptAsync } from "@/lib/rate-limit";
import { recordLoginFailureAsync, reserveLoginAttemptAsync } from "./login-lockout";
import { accountAccess } from "./identity-templates";
import { createSessionToken, getConfiguredSessionTtlSeconds, verifyPending2faToken } from "./session";
import { verifyTwoFactorChallenge } from "./two-factor-challenge";

const logger = createLogger("auth:verify-login");

export async function completeTwoFactorLogin(pendingToken: string, code: string, clientIp: string) {
  const sessionPayload = await verifyPending2faToken(pendingToken);
  if (!sessionPayload) return { ok: false, code: "PENDING_2FA_EXPIRED" } as const;

  // Look up the user's TOTP secret + live role/status snapshot.
  // Pending-2FA tokens embed roles from password-login time; re-load from DB
  // so revocation/disable mid-pending window cannot mint a stale full session.
  const user = await prisma.user.findUnique({
    where: { id: sessionPayload.userId },
    select: {
      twoFactorSecret: true,
      twoFactorEnabled: true,
      twoFactorRecoveryCodes: true,
      status: true,
      username: true,
      mustChangePassword: true,
      currentTeamId: true,
      currentTeam: { select: { deletedAt: true } },
      teamMembership: { select: { teamId: true, team: { select: { deletedAt: true } }, identityTemplate: { select: { permissions: true } } } },
      roles: { select: { role: { select: { key: true } } } },
    },
  });

  if (!user || user.status === "DISABLED") {
    return { ok: false, code: "PENDING_2FA_EXPIRED" } as const;
  }

  if (!user.twoFactorEnabled || !user.twoFactorSecret) {
    return { ok: false, code: "TWO_FACTOR_DISABLED" } as const;
  }

  // The password stage of this login was already paid for — the pending
  // cookie proves it — so hold the account-lockout gate here as well:
  // an attacker holding the password (and a stolen pending cookie) must
  // not get unlimited TOTP guesses just by rotating IPs past the per-IP
  // limiter above.
  const twoFactorLock = await isAccountLockedAsync(user.username, clientIp);
  if (twoFactorLock.locked) {
    return { ok: false, code: "ACCOUNT_LOCKED" } as const;
  }
  const membership = user.teamMembership && !user.teamMembership.team.deletedAt ? user.teamMembership : null;
  const { roles: liveRoles, currentTeamId: resolvedTeamId } = accountAccess({
    roleKeys: user.roles.map((entry) => entry.role.key),
    liveMembership: membership && { teamId: membership.teamId, templatePermissions: membership.identityTemplate.permissions },
    liveSelectedTeamId: user.currentTeam && !user.currentTeam.deletedAt ? user.currentTeamId : null,
  });
  const rememberSession = sessionPayload.remember === true;
  const sessionMaxAge = await getConfiguredSessionTtlSeconds(rememberSession);
  const attempt = await reserveLoginAttemptAsync(user.username, clientIp);
  if (!attempt.reserved) {
    return { ok: false, code: "ACCOUNT_LOCKED" } as const;
  }

  // An authenticator code first (sealed seed; legacy plaintext still
  // accepted), then a one-use recovery code, consumed atomically. Shared with
  // the 2FA disable / regenerate routes so the two factors stay interchangeable.
  const sealedSecret = user.twoFactorSecret;
  let login: { token: string; usedRecoveryCode: boolean; lastRecoveryCode: boolean } | null = null;
  let invalidFactor = false;
  try {
    login = await prisma.$transaction(async tx => {
      const proof = await verifyTwoFactorChallenge({ userId: sessionPayload.userId, code, sealedSecret, storedRecoveryCodes: user.twoFactorRecoveryCodes }, tx);
      if (!proof.valid) return null;
      const lastRecoveryCode = proof.usedRecoveryCode && proof.remainingUsableRecoveryCodes === 0;
      // Losing the pending challenge to cancellation, replay, credential rotation
      // or expiry rolls back the code/step this same transaction just spent.
      const token = await createSessionToken({ userId: sessionPayload.userId, username: user.username,
        roles: liveRoles, mustChangePassword: user.mustChangePassword, currentTeamId: resolvedTeamId,
      }, { remember: rememberSession, ttlSeconds: sessionMaxAge, credentialBinding: sessionPayload.credentialBinding, lastRecoveryCode }, tx);
      return { token, usedRecoveryCode: proof.usedRecoveryCode, lastRecoveryCode };
    });
    invalidFactor = login === null;
  } finally {
    await settleLoginAttemptAsync(attempt.reservation, invalidFactor);
  }
  if (!login) {
    // A platform administrator's failed code is a platform event too (see /api/login), not the selected customer's.
    const failedAuditTeamId = liveRoles.includes("admin") ? null : resolvedTeamId;
    await auditSystemAction("auth.2fa_failed", { userId: sessionPayload.userId, ip: clientIp }, "WARNING", failedAuditTeamId);
    // Count 2FA misses against the account lockout (same counter the
    // password stage uses). Without this, a leaked password plus IP
    // rotation reduces 2FA to an offline guess of a 6-digit space.
    const lockResult = await recordLoginFailureAsync(user.username, clientIp);
    if (lockResult.locked) {
      await auditSystemAction("auth.account_locked", { username: user.username, ip: clientIp, stage: "2fa", scope: lockResult.scope, failCount: lockResult.failCount, accountFailCount: lockResult.accountFailCount }, "WARNING");
      return { ok: false, code: "ACCOUNT_LOCKED" } as const;
    }
    return { ok: false, code: "TWO_FACTOR_INVALID_CODE" } as const;
  }

  const { token, usedRecoveryCode, lastRecoveryCode } = login;

  await auditUserAction(
    sessionPayload.userId,
    usedRecoveryCode ? "auth.login_2fa_recovery_ok" : "auth.login_2fa_ok",
    { username: user.username, ip: clientIp },
    undefined,
    // Platform administrators' sign-ins are platform events (see /api/login).
    liveRoles.includes("admin") ? null : resolvedTeamId,
  ).catch(error => logger.warn("Second-factor login audit unavailable", error));

  await clearLoginFailureAsync(user.username, clientIp).catch(error => logger.warn("Login failure counter cleanup unavailable", error));
  return { ok: true, token, lastRecoveryCode, sessionMaxAge } as const;
}
