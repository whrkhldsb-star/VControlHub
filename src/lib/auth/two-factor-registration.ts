import { generateSecret, verify as verifyTOTP } from "otplib";
import QRCode from "qrcode";
import { accountSecurityAuditTeam, auditUserAction } from "@/lib/audit/service";
import { prisma } from "@/lib/db";
import { AuthError, ValidationError } from "@/lib/errors";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { verifyPassword } from "./password";
import { checkSecurityChallenge } from "./security-challenge-budget";
import { assertSessionCredentialBinding, captureSessionCredentialBinding, type SessionPayload } from "./session";
import { createTwoFactorEnrollmentToken, openTwoFactorEnrollmentToken } from "./two-factor-enrollment";
import { createTwoFactorRecoveryCodes } from "./two-factor-recovery";
import { sealTwoFactorSecret } from "./two-factor-secret";
import { applyTwoFactorCredentials } from "./two-factor-settings";

function buildOtpauthUrl(secret: string, username: string): string {
  const label = encodeURIComponent(`VControlHub:${username}`);
  const issuer = encodeURIComponent("VControlHub");
  return `otpauth://totp/${label}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;
}

export async function prepareTwoFactorEnrollment(session: SessionPayload, currentPassword: string, locale: Locale) {
  const user = await prisma.user.findUnique({
    where: { id: session.userId },
    select: { twoFactorEnabled: true, twoFactorSecret: true, passwordHash: true, sessionEpoch: true, status: true },
  });
  if (!user || user.status === "DISABLED") {
    throw new AuthError(t("backend.auth.sessionCredentialsChanged", locale));
  }
  assertSessionCredentialBinding(session, user);
  if (!await checkSecurityChallenge(session.userId, () => verifyPassword(currentPassword, user.passwordHash), Boolean)) {
    return { status: "incorrect-password" } as const;
  }

  // Enabled means a secret too (as login and enable read it): an account
  // flagged without one — imported from a standard export — must be able
  // to enrol again rather than be told it already has 2FA.
  if (user.twoFactorEnabled && user.twoFactorSecret) {
    return { status: "already-enabled" } as const;
  }

  const secret = generateSecret();
  const otpauthUrl = buildOtpauthUrl(secret, session.username || "user");
  // Generate QR offline so the TOTP secret never leaves the host as a third-party query string.
  const qrDataUrl = await QRCode.toDataURL(otpauthUrl, {
    errorCorrectionLevel: "M",
    margin: 1,
    width: 200,
  });
  const enrollmentToken = createTwoFactorEnrollmentToken({
    userId: session.userId,
    secret,
    binding: captureSessionCredentialBinding(user),
  });

  return { status: "ready", enrollment: { secret, otpauthUrl, qrDataUrl, enrollmentToken } } as const;
}

export async function enableTwoFactor(
  session: SessionPayload, body: { code: string; enrollmentToken: string }, locale: Locale,
) {
  const { code, enrollmentToken } = body;

  // Refuse to overwrite an already-enabled 2FA secret. Re-setup requires
  // disable (with a valid current TOTP) first so a stolen session cannot
  // silently replace the authenticator seed.
  const existing = await prisma.user.findUnique({
    where: { id: session.userId },
    select: { twoFactorEnabled: true, twoFactorSecret: true, passwordHash: true, sessionEpoch: true },
  });
  if (!existing) throw new AuthError(t("backend.auth.sessionCredentialsChanged", locale));
  if (existing.twoFactorEnabled && existing.twoFactorSecret) {
    return null;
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
  // step the same code could disable 2FA again within the 30 s window.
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

  // Only the HMAC fingerprints are persisted. The owner sees these codes once.
  return { credentialBinding, revokedApiTokens, recoveryCodes: recovery.codes };
}
