import { Prisma } from "@prisma/client";
import { z } from "zod";

import { accountSecurityAuditTeam, auditUserAction } from "@/lib/audit/service";
import { prisma } from "@/lib/db";
import { lockUserRow } from "./user-lock";
import { checkSecurityChallenge } from "./security-challenge-budget";
import { verifyTwoFactorChallenge } from "./two-factor-challenge";
import { AuthError, ForbiddenError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { assertSessionCredentialBinding, captureSessionCredentialBinding, consumeSessionRecoveryGrace, countActiveApiTokens, revokeUserApiTokens, sessionRecoveryGraceExpiresAt, type SessionPayload } from "./session";
import { verifyPassword } from "./password";
import { isAcceptableTwoFactorCodeShape } from "./two-factor-challenge-shape";

type TwoFactorCredentialSnapshot = {
  passwordHash: string;
  sessionEpoch: number;
  twoFactorEnabled: boolean;
  twoFactorSecret: string | null;
};

type FactorUpdate = Pick<Prisma.UserUpdateManyMutationInput, "twoFactorEnabled" | "twoFactorSecret" | "twoFactorRecoveryCodes" | "lastAcceptedTotpStep">;

export const factorSettingsProof = z.union([
  z.object({ code: z.string().min(1) }).strict(),
  z.object({ currentPassword: z.string().min(1).max(128) }).strict(),
]);

export type TwoFactorChangeOptions = {
  /**
   * Whether the change also revokes the API tokens the account created (default: yes). Turning the second
   * factor on or off changes how the account is protected; a fresh set of recovery codes does not, and
   * must leave the owner's automation alone.
   */
  revokeApiTokens?: boolean;
};

/** Spending a one-use factor and committing the authorized change must succeed together. */
export async function changeTwoFactorWithProof<T>(
  session: SessionPayload, input: z.infer<typeof factorSettingsProof>, mutation: () => { data: FactorUpdate; value: T },
  options: TwoFactorChangeOptions = {},
) {
  if (session.mustChangePassword && !("currentPassword" in input)) throw new ForbiddenError(t("apiCopy.password.change.required.77288ba7"));
  if ("code" in input && !isAcceptableTwoFactorCodeShape(input.code)) throw new ValidationError(t("api.auth.twoFactor.invalidCode"));
  const result = await checkSecurityChallenge(session.userId, () => prisma.$transaction(async tx => {
    await lockUserRow(tx, session.userId);
    const user = await tx.user.findUnique({
      where: { id: session.userId },
      select: { passwordHash: true, sessionEpoch: true, status: true, twoFactorEnabled: true, twoFactorSecret: true, twoFactorRecoveryCodes: true },
    });
    if (!user || user.status === "DISABLED") throw new AuthError(t("backend.auth.sessionCredentialsChanged"));
    assertSessionCredentialBinding(session, user);
    if (!user.twoFactorEnabled || !user.twoFactorSecret) throw new ValidationError(t("api.auth.twoFactor.notEnabled"));
    let usedRecoveryCode = false;
    if ("currentPassword" in input) {
      // Password alone is never sufficient. The signed final-code grant belongs
      // to this sign-in and epoch, and its claim rolls back with the mutation.
      if (!sessionRecoveryGraceExpiresAt(session) || !await verifyPassword(input.currentPassword, user.passwordHash)
        || !await consumeSessionRecoveryGrace(tx, session)) return null;
    } else {
      const proof = await verifyTwoFactorChallenge({
        userId: session.userId, code: input.code, sealedSecret: user.twoFactorSecret, storedRecoveryCodes: user.twoFactorRecoveryCodes,
      }, tx);
      if (!proof.valid) return null;
      usedRecoveryCode = proof.usedRecoveryCode;
    }
    const { data, value } = mutation();
    const { credentialBinding, revokedApiTokens } = await applyTwoFactorCredentials(session, user, data, tx, options);
    return { credentialBinding, usedRecoveryCode, value, revokedApiTokens };
  }), changed => changed !== null);
  if (!result) throw new ValidationError("currentPassword" in input ? t("api.auth.twoFactor.recoveryGraceRefused") : t("api.auth.twoFactor.invalidCode"));
  return result;
}

/** Change only the factor state that was verified, retiring old sessions atomically. */
export async function updateTwoFactorCredentials(
  session: SessionPayload,
  verified: TwoFactorCredentialSnapshot,
  data: FactorUpdate,
  db?: Prisma.TransactionClient,
  options: TwoFactorChangeOptions = {},
): Promise<ReturnType<typeof captureSessionCredentialBinding>> {
  return (await applyTwoFactorCredentials(session, verified, data, db, options)).credentialBinding;
}

/** {@link updateTwoFactorCredentials}, also saying how many API tokens the change revoked. */
export async function applyTwoFactorCredentials(
  session: SessionPayload,
  verified: TwoFactorCredentialSnapshot,
  data: FactorUpdate,
  db?: Prisma.TransactionClient,
  options: TwoFactorChangeOptions = {},
): Promise<{ credentialBinding: ReturnType<typeof captureSessionCredentialBinding>; revokedApiTokens: number }> {
  if (!db) return prisma.$transaction(tx => applyTwoFactorCredentials(session, verified, data, tx, options));
  // A revocation can land after the API guard but before the credential read.
  // That newer database snapshot must not refresh the revoked caller's cookie.
  assertSessionCredentialBinding(session, verified);
  const changed = await db.user.updateMany({
    where: {
      id: session.userId,
      passwordHash: verified.passwordHash,
      sessionEpoch: verified.sessionEpoch,
      status: { not: "DISABLED" },
      twoFactorEnabled: verified.twoFactorEnabled,
      twoFactorSecret: verified.twoFactorSecret,
    },
    data: { ...data, sessionEpoch: { increment: 1 } },
  });
  if (changed.count !== 1) {
    throw new AuthError(t("backend.auth.sessionCredentialsChanged"));
  }
  // Revoke active API bearer tokens alongside cookie sessions whenever 2FA posture changes — and only then.
  const revokedApiTokens = options.revokeApiTokens === false ? 0 : await revokeUserApiTokens(db, session.userId);
  // Carry the exact state installed by this operation through cookie minting.
  // Re-reading a newer epoch would bless a concurrent reset we never proved.
  return {
    credentialBinding: captureSessionCredentialBinding({
      passwordHash: verified.passwordHash,
      sessionEpoch: verified.sessionEpoch + 1,
    }),
    revokedApiTokens,
  };
}

/** Imported accounts can retain the enabled flag without a second-factor credential. */
export async function getAccountSecurity(userId: string) {
  const [user, activeApiTokens] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { twoFactorEnabled: true, twoFactorSecret: true } }),
    countActiveApiTokens(userId),
  ]);
  return { twoFactorEnabled: Boolean(user?.twoFactorEnabled && user.twoFactorSecret), activeApiTokens };
}

export async function disableTwoFactor(session: SessionPayload, body: z.infer<typeof factorSettingsProof>) {
  const { credentialBinding, usedRecoveryCode, revokedApiTokens } = await changeTwoFactorWithProof(session, body, () => ({
    data: { twoFactorEnabled: false, twoFactorSecret: null, twoFactorRecoveryCodes: Prisma.DbNull },
    value: null,
  }));
  await auditUserAction(
    session.userId,
    "auth.2fa.disable",
    { userId: session.userId, usedRecoveryCode, revokedApiTokens, ...("currentPassword" in body ? { usedRecoveryGrace: true } : {}) },
    // Revoked API tokens stop the owner's automation: that has to be findable in the audit log.
    revokedApiTokens > 0 ? "WARNING" : "INFO",
    accountSecurityAuditTeam(session),
  );

  return { credentialBinding, revokedApiTokens };
}
