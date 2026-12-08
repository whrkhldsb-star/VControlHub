/**
 * 2FA Disable — verify the current second factor, then disable 2FA.
 * POST /api/auth/2fa/disable  { code } or { currentPassword } with final-code recovery grace.
 *
 * `code` is an authenticator code OR one of the account's recovery codes. A
 * recovery code has to be accepted here: it is enough to sign in, and this is
 * the only self-service way off 2FA once the authenticator device is gone.
 */
import { Prisma } from "@prisma/client";

import { changeTwoFactorWithProof, factorSettingsProof } from "@/lib/auth/two-factor-settings";
import { refreshedSessionResponse } from "@/lib/auth/refreshed-session-response";
import { accountSecurityAuditTeam, auditUserAction } from "@/lib/audit/service";
import { withApiRoute } from "@/lib/http/api-guard";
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
      errorMessage: t("api.auth.twoFactor.disableFailed", locale),
      bodySchema: factorSettingsProof,
    },
    async ({ session, body }) => {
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

      return refreshedSessionResponse(session, request, { success: true, revokedApiTokens }, credentialBinding);
    },
  );
}
