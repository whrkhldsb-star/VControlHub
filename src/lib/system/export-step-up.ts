/**
 * A full export carries every secret of the platform (SSH keys, server passwords, provider keys) in one file. A
 * signed-in browser alone must not be able to take it: the account's current password is asked again, as for
 * changing its second factor. Wrong guesses share the account's security-challenge budget, so the export cannot
 * be used to try passwords.
 */
import { prisma } from "@/lib/db";
import { verifyPassword } from "@/lib/auth/password";
import { checkSecurityChallenge } from "@/lib/auth/security-challenge-budget";
import { assertSessionCredentialBinding, type SessionPayload } from "@/lib/auth/session";
import { AuthError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";

/** Whether `currentPassword` is the password of the signed-in account; refused outright for a stale session. */
export async function verifyExportStepUp(session: SessionPayload, currentPassword: string): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: session.userId },
    select: { passwordHash: true, sessionEpoch: true, status: true },
  });
  if (!user || user.status === "DISABLED") throw new AuthError(t("backend.auth.sessionCredentialsChanged"));
  // A session from before a password change or a sign-out everywhere does not get to prove anything.
  assertSessionCredentialBinding(session, user);
  return checkSecurityChallenge(session.userId, () => verifyPassword(currentPassword, user.passwordHash), Boolean);
}
