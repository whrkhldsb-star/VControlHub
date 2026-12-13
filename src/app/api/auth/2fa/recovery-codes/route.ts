/**
 * Regenerate single-use 2FA recovery codes for the current account.
 * A live second factor is required so a stolen browser session cannot replace
 * an account's last-resort recovery path. One of the account's own recovery
 * codes counts as that factor (and is consumed) — otherwise a user whose
 * authenticator is gone could never top the set back up, and would be locked
 * out for good once the last code was spent.
 */
import { createTwoFactorRecoveryCodes } from "@/lib/auth/two-factor-recovery";
import { changeTwoFactorWithProof, factorSettingsProof } from "@/lib/auth/two-factor-settings";
import { refreshedSessionResponse } from "@/lib/auth/refreshed-session-response";
import { accountSecurityAuditTeam, auditUserAction } from "@/lib/auth/audit-log";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { getServerLocale, t } from "@/lib/i18n/translations";

export async function POST(request: Request) {
  const locale = await getServerLocale();
  return withApiRoute(
    request,
    {
      requireAuth: true,
      allowFinalCodeRecovery: true,
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: t("api.auth.twoFactor.recoveryCodesFailed", locale),
      bodySchema: factorSettingsProof,
    },
    async ({ session, body }) => {
      // New recovery codes do not change how the account is protected: the API tokens it created stay valid.
      // They used to be revoked here without a word, which broke the owner's automation.
      const { credentialBinding, usedRecoveryCode, value: recoveryCodes } = await changeTwoFactorWithProof(session, body, () => {
        const recovery = createTwoFactorRecoveryCodes();
        return { data: { twoFactorRecoveryCodes: recovery.hashes }, value: recovery.codes };
      }, { revokeApiTokens: false });
      await auditUserAction(
        session.userId,
        "auth.2fa.recovery_codes_regenerated",
        { userId: session.userId, usedRecoveryCode, ...("currentPassword" in body ? { usedRecoveryGrace: true } : {}) },
        "WARNING",
        accountSecurityAuditTeam(session),
      );

      return refreshedSessionResponse(session, request, { success: true, recoveryCodes }, credentialBinding);
    },
  );
}
