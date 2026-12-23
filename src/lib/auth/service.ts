import { createHash, randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";

import { auditUserAction } from "./audit-log";
import { getRateLimitStore } from "@/lib/rate-limit/store";
import { ValidationError } from "@/lib/errors";
import { hashPassword, verifyPassword } from "./password";
import { validatePasswordPolicy } from "./password-policy";
import { changePasswordSchema, loginSchema, type ChangePasswordInput, type LoginInput } from "./schema";
import { DEFAULT_ROLE_PERMISSIONS, getPermissionsFromRoles, type Permission, type RoleKey } from "./rbac";
import type { UserPreferences } from "@/lib/settings/user-preferences";
import { normalizeUserPreferencesForSession } from "./user-preferences";
import { resolveSessionPermissions } from "./identity-templates";
import { assertSessionCredentialBinding, captureSessionCredentialBinding, verifiedSessionExpiresAt, type SessionCredentialBinding, type SessionPayload } from "./session";
import { t } from "@/lib/i18n/service-translations";

export type AuthenticatedUser = {
 id: string;
 username: string;
 displayName: string | null;
 mustChangePassword: boolean;
 twoFactorEnabled: boolean;
 /** True when a sealed TOTP seed is present; secret itself is never returned from authenticateUser. */
 hasTwoFactorSecret: boolean;
 status: string;
 roles: RoleKey[];
 permissions: Permission[];
 preferences: UserPreferences;
 currentTeamId: string | null;
 /** Server-only proof; never return this authentication result as an API DTO. */
 credentialBinding: SessionCredentialBinding;
};

export type ChangePasswordResult =
  | { success: true; credentialBinding: SessionCredentialBinding }
  /** `reason` names the one refusal that counts against the attempt budget: a wrong current password. */
  | { success: false; error: string; reason?: "currentPasswordIncorrect" };

/**
 * What a password change would be refused for before the current password is checked: the form's own fields,
 * the platform's password policy, and a forced change that keeps the temporary password. None of it runs bcrypt
 * or proves anything about the current password, so none of it spends one of the attempts — a policy mistake
 * typed five times used to lock the form for fifteen minutes. Throws the schema's ZodError for malformed input.
 */
export async function precheckPasswordChange(input: ChangePasswordInput, session: Pick<SessionPayload, "userId">): Promise<string | null> {
  const payload = changePasswordSchema.parse({
    currentPassword: input.currentPassword,
    newPassword: input.newPassword,
    confirmPassword: input.confirmPassword ?? input.newPassword,
  });
  const user = await prisma.user.findUnique({ where: { id: session.userId }, select: { mustChangePassword: true } });
  if (!user) return t("backend.auth.userNotFound");
  // Typed again as the new one: the temporary password stays the password. (changePassword re-checks this
  // against the stored hash once the current password is proven.)
  if (user.mustChangePassword && payload.newPassword === payload.currentPassword) return t("backend.auth.temporaryPasswordReused");
  return validatePasswordPolicy(payload.newPassword);
}

const PASSWORD_CHANGE_FAILURES = 5;
const PASSWORD_CHANGE_WINDOW_MS = 15 * 60_000;

/**
 * One try of the current password on the change form, out of five per account in fifteen minutes. Reserved
 * before bcrypt runs (an open session must not be able to guess the password, or flood the hash pool, without
 * limit) and charged only when the current password turns out wrong: settle(false) gives it back.
 * Null when the budget is spent.
 */
export async function reservePasswordChangeAttempt(userId: string): Promise<{ settle: (failed: boolean) => Promise<void> } | null> {
  const key = `password-change-attempt:${createHash("sha256").update(userId).digest("hex")}`;
  const store = getRateLimitStore();
  const ticket = randomUUID();
  if (!await store.reserveChallenge(key, ticket, PASSWORD_CHANGE_WINDOW_MS, PASSWORD_CHANGE_FAILURES)) return null;
  return {
    settle: async (failed: boolean) => {
      try {
        await store.settleChallenge(key, ticket, failed, PASSWORD_CHANGE_WINDOW_MS, PASSWORD_CHANGE_FAILURES);
      } catch {
        // An unsettled reservation expires on its own; the change itself already happened (or did not).
      }
    },
  };
}

// `skipPasswordChange` was removed deliberately: every writer of
// `mustChangePassword = true` (bootstrap admin, admin-provisioned accounts,
// admin-forced resets) distributes a credential somebody else already knows,
// so the flag must only ever be cleared by the owner setting a new password.

function deriveRoleKeys(keys: string[]): RoleKey[] {
 return keys.filter((key): key is RoleKey => key in DEFAULT_ROLE_PERMISSIONS);
}

/**
 * Fixed cost-12 bcrypt hash of a random placeholder. Compared against when a
 * username does not exist so failed logins take the same time whether or not
 * the account is real. Not a credential: it hashes no secret anyone can use.
 */
const DUMMY_PASSWORD_HASH_FOR_TIMING =
  "$2b$12$iyxLnESNwAUrz8qhz2FYCOwXhUeOv1zwowkGuJsB6xvaXjKuKzGN.";

export async function authenticateUser(input: LoginInput): Promise<AuthenticatedUser | null> {
 const parsed = loginSchema.safeParse(input);
 if (!parsed.success) {
 return null;
 }
 const payload = parsed.data;

 const user = await prisma.user.findUnique({
 where: { username: payload.username },
 include: {
 teamMembership: { select: { teamId: true, team: { select: { deletedAt: true } }, identityTemplate: { select: { permissions: true } } } },
 roles: {
 include: {
 role: true,
 },
 },
 },
 });

 if (!user) {
  // Username-enumeration timing: an existing account costs a full bcrypt
  // compare (SALT_ROUNDS = 12, hundreds of ms) while a missing one returned
  // immediately. Burn the same cost on a fixed dummy hash so the response
  // time cannot be used to probe which usernames exist.
  await verifyPassword(payload.password, DUMMY_PASSWORD_HASH_FOR_TIMING);
  return null;
 }

 const passwordMatches = await verifyPassword(payload.password, user.passwordHash);
 if (!passwordMatches || user.status === "DISABLED" || (user.twoFactorEnabled && !user.twoFactorSecret)) {
 return null;
 }

 // compat(remove by 2027-06-30): rewrite a bare bcrypt hash stored before the prehash (2026-10-31).
 // Upgrade only the credential we proved. A concurrent reset/disable wins;
 // never mint a session bound to a newer password we have not verified.
 // Sessions are bound to the hash, so the rewrite signs the account out
 // everywhere else; it advances the session epoch as well, as every other
 // password write does, so the list of signed-in devices drops them too.
 // For a 2FA account that would let anyone holding only the
 // password trigger that before the second factor: those accounts keep the
 // legacy hash until their next password change.
 const twoFactorGuarded = user.twoFactorEnabled && Boolean(user.twoFactorSecret);
 if (/^\$2[aby]\$/.test(user.passwordHash) && !twoFactorGuarded) {
   const nextHash = await hashPassword(payload.password);
   const mustChangePassword = user.mustChangePassword || Buffer.byteLength(payload.password, "utf8") >= 72;
   const upgraded = await prisma.user.updateMany({
     where: { id: user.id, passwordHash: user.passwordHash, sessionEpoch: user.sessionEpoch ?? 0, status: { not: "DISABLED" } },
     data: { passwordHash: nextHash, mustChangePassword, sessionEpoch: { increment: 1 } },
   });
   if (upgraded.count !== 1) return null;
   user.passwordHash = nextHash;
   user.sessionEpoch = (user.sessionEpoch ?? 0) + 1;
   user.mustChangePassword = mustChangePassword;
 }

 const assignedRoleKeys = user.roles.map((entry) => entry.role.key);
 const roleKeys = deriveRoleKeys(assignedRoleKeys);
 // Same resolution as the session, so the login redirect matches the guards.
 const membership = user.teamMembership && !user.teamMembership.team.deletedAt ? user.teamMembership : null;
 const permissions = resolveSessionPermissions({
   roles: roleKeys,
   accountPermissions: getPermissionsFromRoles(roleKeys),
   identityPermissions: membership ? membership.identityTemplate.permissions : null,
 });

 return {
 id: user.id,
 username: user.username,
 displayName: user.displayName,
 mustChangePassword: user.mustChangePassword,
 twoFactorEnabled: user.twoFactorEnabled,
 hasTwoFactorSecret: Boolean(user.twoFactorSecret),
 status: user.status,
 roles: roleKeys,
 permissions,
 preferences: normalizeUserPreferencesForSession(user.preferences, {
   roles: roleKeys,
   permissions,
 }),
 currentTeamId: roleKeys.includes("admin") ? user.currentTeamId : (membership?.teamId ?? null),
 credentialBinding: captureSessionCredentialBinding(user),
 };
}

export async function changePassword(input: ChangePasswordInput, session: SessionPayload): Promise<ChangePasswordResult> {
  const payload = changePasswordSchema.parse({
    currentPassword: input.currentPassword,
    newPassword: input.newPassword,
    confirmPassword: input.confirmPassword ?? input.newPassword,
  });

  const user = await prisma.user.findUnique({
    where: { id: session.userId },
    select: {
      id: true,
      passwordHash: true,
      sessionEpoch: true,
      mustChangePassword: true,
    },
  });

  if (!user) {
    return { success: false, error: t("backend.auth.userNotFound") };
  }
  assertSessionCredentialBinding(session, user);

  const passwordMatches = await verifyPassword(payload.currentPassword, user.passwordHash);
  if (!passwordMatches) {
    return { success: false, error: t("backend.auth.currentPasswordIncorrect"), reason: "currentPasswordIncorrect" };
  }

  if (user.mustChangePassword && await verifyPassword(payload.newPassword, user.passwordHash)) {
    throw new ValidationError(t("backend.auth.temporaryPasswordReused"));
  }

  const policyError = await validatePasswordPolicy(payload.newPassword);
  if (policyError) {
    return { success: false, error: policyError };
  }

  const nextPasswordHash = await hashPassword(payload.newPassword);

  // Rotate the password hash / sessionEpoch and revoke all active API bearer tokens
  // atomically so a transient failure cannot commit a password rotation while leaving
  // previously issued bearer tokens live.
  const rotated = await prisma.$transaction(async (tx) => {
    const updated = await tx.user.updateMany({
      where: {
        id: session.userId,
        passwordHash: user.passwordHash,
        sessionEpoch: user.sessionEpoch ?? 0,
        mustChangePassword: user.mustChangePassword,
        status: { not: "DISABLED" },
      },
      data: {
        passwordHash: nextPasswordHash,
        mustChangePassword: false,
        status: "ACTIVE",
        sessionEpoch: { increment: 1 },
      },
    });
    if (updated.count !== 1) return false;

    if (typeof (tx as { apiToken?: { updateMany?: unknown } }).apiToken?.updateMany === "function") {
      await tx.apiToken.updateMany({
        where: { createdBy: session.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    return true;
  });
  if (!rotated) {
    return { success: false, error: t("backend.auth.sessionCredentialsChanged") };
  }

  // Account-level, deliberately unstamped — see auth.password_change_skipped.
  await auditUserAction(session.userId, "auth.password_change", { userId: session.userId });

  return {
    success: true,
    credentialBinding: {
      ...captureSessionCredentialBinding({ passwordHash: nextPasswordHash, sessionEpoch: (user.sessionEpoch ?? 0) + 1 }),
      expiresAt: verifiedSessionExpiresAt(session),
    },
  };
}
