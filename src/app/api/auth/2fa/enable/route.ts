/**
 * 2FA Enable — after verifying the TOTP code, saves the secret to DB.
 * POST /api/auth/2fa/enable  { code, enrollmentToken }
 *
 * The seed comes out of the signed enrollment ticket minted by
 * `/api/auth/2fa/setup`, not out of the request body. Accepting a raw seed here
 * meant a session could bind the account to an authenticator of its own
 * choosing, and the TOTP check was self-referential: whoever supplied the seed
 * could compute a code that matched it.
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { verify as verifyTOTP } from "otplib";

import { assertSessionCredentialBinding, captureSessionCredentialBinding } from "@/lib/auth/session";
import { openTwoFactorEnrollmentToken } from "@/lib/auth/two-factor-enrollment";
import { sealTwoFactorSecret } from "@/lib/auth/two-factor-secret";
import { createTwoFactorRecoveryCodes } from "@/lib/auth/two-factor-recovery";
import { applyTwoFactorCredentials } from "@/lib/auth/two-factor-settings";
import { refreshedSessionResponse } from "@/lib/auth/refreshed-session-response";
import { accountSecurityAuditTeam, auditUserAction } from "@/lib/audit/service";
import { prisma } from "@/lib/db";
import { withApiRoute } from "@/lib/http/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { getServerLocale, t } from "@/lib/i18n/translations";

import { AuthError, ValidationError } from "@/lib/errors";
const enableSchema = z.object({
  code: z.string().min(1),
  enrollmentToken: z.string().min(1),
});

export async function POST(request: Request) {
  const locale = await getServerLocale();
  return withApiRoute(
    request,
    {
      requireAuth: true,
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: t("api.auth.twoFactor.enableFailed", locale),
      bodySchema: enableSchema,
    },
    async ({ session, body }) => {
      const { code, enrollmentToken } = body;

      // Refuse to overwrite an already-enabled 2FA secret. Re-setup requires
      // disable (with a valid current TOTP) first so a stolen session cannot
      // silently replace the authenticator seed.
      const existing = await prisma.user.findUnique({
        where: { id: session.userId },
        select: { twoFactorEnabled: true, twoFactorSecret: true, passwordHash: true, sessionEpoch: true },
      });
      if (!existing) throw new AuthError(t("backend.auth.sessionCredentialsChanged", locale));
      if (existing?.twoFactorEnabled && existing.twoFactorSecret) {
        return NextResponse.json(
          {
            error: t("api.auth.twoFactor.alreadyEnabled", locale),
          },
          { status: 400 },
        );
      }

      // Forged, expired, or issued-to-another-account tickets all land here.
      // Reported as an invalid code on purpose: the distinction is not useful to
      // a caller, and the recovery action is the same — restart setup.
      assertSessionCredentialBinding(session, existing);
      const secret = openTwoFactorEnrollmentToken(enrollmentToken, {
        userId: session.userId,
        binding: captureSessionCredentialBinding(existing),
      });
      if (!secret) {
        throw new ValidationError(t("api.auth.twoFactor.enrollmentExpired", locale));
      }

      const totp = await verifyTOTP({ token: code, secret });
      if (!totp.valid) {
        throw new ValidationError(t("api.auth.twoFactor.invalidCode", locale));
      }
      // The enrolment code is spent like every later one: without recording its
      // step the same code could disable 2FA again within the 30 s window (R0-04).
      const acceptedStep = "timeStep" in totp && Number.isSafeInteger(totp.timeStep) ? totp.timeStep : null;

      const recovery = createTwoFactorRecoveryCodes();

      // Encrypt at rest — DB dumps / backups must not yield usable TOTP seeds.
      const { credentialBinding, revokedApiTokens } = await applyTwoFactorCredentials(session, existing, {
          twoFactorEnabled: true,
          twoFactorSecret: sealTwoFactorSecret(secret),
          twoFactorRecoveryCodes: recovery.hashes,
          lastAcceptedTotpStep: acceptedStep,
      });

      // Sessions minted before this upgrade never passed a second factor.
      // The atomic epoch increment retires them all; a replacement cookie minted
      // against the new epoch keeps *this* browser logged in.

      await auditUserAction(
        session.userId,
        "auth.2fa.enable",
        { userId: session.userId, revokedApiTokens },
        // Tokens issued before the second factor existed are revoked with the old sessions: say so in the trail.
        revokedApiTokens > 0 ? "WARNING" : "INFO",
        accountSecurityAuditTeam(session),
      );

      // Plaintext recovery codes are returned once, over the authenticated
      // response. Only HMAC fingerprints are persisted.
      return refreshedSessionResponse(session, request, {
        success: true,
        recoveryCodes: recovery.codes,
        revokedApiTokens,
      }, credentialBinding);
    },
  );
}
