import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { z, ZodError } from "zod";

import { withApiRoute } from "@/lib/auth/api-guard";
import { getApiSession } from "@/lib/auth/api-session";
import { hasBearerAuthorization } from "@/lib/auth/bearer-token";
import { apiError } from "@/lib/http/api-error";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { serverT } from "@/lib/i18n/server-locale";
import type { SessionPayload } from "@/lib/auth/session";
import { config } from "@/lib/config/env";
import { hostPrefixedCookieName, readPrefixedCookieFromStore } from "@/lib/auth/cookie-prefix";
import {
  createSessionToken,
  getConfiguredSessionTtlSeconds,
  getSessionCookieName,
  sessionTokenExpiresAt,
} from "@/lib/auth/session";
import { changePassword, precheckPasswordChange, reservePasswordChangeAttempt } from "@/lib/auth/service";
import { isRequestHttps } from "@/lib/http/request-https";

const passwordInput = z.object({
  currentPassword: z.string(),
  newPassword: z.string(),
  confirmPassword: z.string(),
});

export async function POST(request: Request) {
  return withApiRoute(request, {
    rateLimit: GENERAL_WRITE_LIMIT,
    bodySchema: passwordInput,
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
  }, async ({ body }) => {
    // requireAuth rejects the forced-reset sessions this endpoint must accept.
    const session = hasBearerAuthorization(request) ? null : await getApiSession();
    if (!session) return apiError(401, apiCopy("apiCopy.not.authenticated.or.session.expired.b1714d99"), "AUTH_REQUIRED");
    return rotatePassword(request, session, body);
  });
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

    // Session cookies are bound to the password they were minted against, so the
    // change just invalidated every session of this account — including the one
    // making this request. That is the point for the *other* sessions, but the
    // user who typed their own new password must not be kicked to /login, so mint
    // a replacement cookie for this session against the new credential.
    // Same sign-in, same lifetime: minting with the default TTL cut a 30-day "remember me" session
    // to 7 days (the 2FA changes already keep the original expiry).
    const cookieStore = await cookies();
    const baseSessionName = getSessionCookieName();
    const expiresAt = sessionTokenExpiresAt(readPrefixedCookieFromStore(cookieStore, baseSessionName));
    const ttlSeconds = expiresAt
      ? Math.max(1, Math.min(Math.ceil((expiresAt - Date.now()) / 1000), await getConfiguredSessionTtlSeconds(true)))
      : await getConfiguredSessionTtlSeconds(false);
    const refreshedToken = await createSessionToken({
      userId: session.userId,
      username: session.username,
      roles: session.roles,
      // changePassword clears this flag; carry the post-change value, not the
      // pre-change one, or a forced-reset user would be sent back to this page.
      mustChangePassword: false,
      currentTeamId: session.currentTeamId,
    }, { credentialBinding: result.credentialBinding, expiresAt });
    const cookieSecure = isRequestHttps(request);
    const sessionWriteName = hostPrefixedCookieName(baseSessionName, cookieSecure, !config.auth.sessionCookieName);
    cookieStore.set(sessionWriteName, refreshedToken, {
      httpOnly: true,
      sameSite: "lax",
      secure: cookieSecure,
      path: "/",
      maxAge: ttlSeconds,
    });
    if (cookieSecure && sessionWriteName !== baseSessionName) {
      cookieStore.set(baseSessionName, "", {
        httpOnly: true,
        sameSite: "lax",
        secure: true,
        path: "/",
        maxAge: 0,
      });
    }

    revalidatePath("/");
    revalidatePath("/account/password");

    return Response.json({ success: tr("accountPasswordPage.action.success") });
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
