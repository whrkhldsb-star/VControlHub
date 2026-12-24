import { revalidatePath } from "next/cache";
import { z, ZodError } from "zod";

import { withApiRoute } from "@/lib/auth/api-guard";
import { apiError } from "@/lib/http/api-error";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { serverT } from "@/lib/i18n/server-locale";
import type { SessionPayload } from "@/lib/auth/session";
import { refreshedSessionResponse } from "@/lib/auth/refreshed-session-response";
import { changePassword, precheckPasswordChange, reservePasswordChangeAttempt } from "@/lib/auth/service";

const passwordInput = z.object({
  currentPassword: z.string(),
  newPassword: z.string(),
  confirmPassword: z.string(),
});

export async function POST(request: Request) {
  return withApiRoute(request, {
    requireAuth: true,
    allowMustChangePassword: true,
    rateLimit: GENERAL_WRITE_LIMIT,
    bodySchema: passwordInput,
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
  }, ({ session, body }) => rotatePassword(request, session, body));
}

async function rotatePassword(request: Request, session: SessionPayload, input: z.infer<typeof passwordInput>) {
  const tr = await serverT();
  let attempt: Awaited<ReturnType<typeof reservePasswordChangeAttempt>> = null;
  try {
    // What can be refused without the current password — a mismatched confirmation, the password policy, the
    // temporary password typed again — is refused first and costs no attempt.
    const refused = await precheckPasswordChange(input, session);
    if (refused) return apiError(400, refused, "VALIDATION_FAILED");

    // Every check of the current password counts, so an open session (a stolen cookie, an unattended browser)
    // cannot guess it here without limit — nor saturate the bcrypt pool. Only a wrong one is charged.
    attempt = await reservePasswordChangeAttempt(session.userId);
    if (!attempt) {
      return apiError(429, tr("accountPasswordPage.action.tooManyAttempts"), "RATE_LIMITED");
    }

    const result = await changePassword(input, session);
    const reservation = attempt;
    attempt = null;
    await reservation.settle(!result.success && result.reason === "currentPasswordIncorrect");

    if (!result.success) {
      return apiError(400, result.error ?? tr("accountPasswordPage.action.errorFallback"), "VALIDATION_FAILED");
    }

    revalidatePath("/");
    revalidatePath("/account/password");

    // The change ended every session of this account, this one too. The person who just typed the new password stays
    // signed in on this device, for as long as this sign-in was good for.
    const { credentialBinding, revokedApiTokens } = result;
    return refreshedSessionResponse(session, request, {
      success: tr(revokedApiTokens > 0 ? "accountPasswordPage.action.successTokens" : "accountPasswordPage.action.success", { count: revokedApiTokens }),
    }, credentialBinding);
  } catch (error) {
    // A failure that is not about the current password (a revoked session, a database fault) costs no attempt.
    await attempt?.settle(false);
    if (error instanceof ZodError) {
      // Input validation: say what is wrong in the user's language, not the validator's JSON.
      const mismatch = error.issues.some((issue) => issue.path.includes("confirmPassword"));
      return apiError(400, tr(mismatch ? "accountPasswordPage.action.mismatch" : "accountPasswordPage.action.invalidInput"), "VALIDATION_FAILED");
    }
    throw error;
  }
}
