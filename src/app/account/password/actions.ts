"use server";

import { revalidatePath } from "next/cache";
import { cookies, headers } from "next/headers";
import { ZodError } from "zod";

import { config } from "@/lib/config/env";
import { hostPrefixedCookieName, readPrefixedCookieFromStore } from "@/lib/auth/cookie-prefix";
import { requireSession } from "@/lib/auth/require-session";
import {
  createSessionToken,
  getConfiguredSessionTtlSeconds,
  getSessionCookieName,
  sessionTokenExpiresAt,
} from "@/lib/auth/session";
import { changePassword, precheckPasswordChange, reservePasswordChangeAttempt } from "@/lib/auth/service";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { getErrorMessage } from "@/lib/http/error-message";
import { isRequestHttps } from "@/lib/http/request-https";
import { withServerActionLocale } from "@/lib/i18n/server-locale";

export type AccountPasswordActionState = {
  error?: string;
  success?: string;
};

export async function changePasswordAction(
  _prevState: AccountPasswordActionState | null,
  formData: FormData,
) {
  return withServerActionLocale(() => changePasswordActionImpl(_prevState, formData));
}

async function changePasswordActionImpl(
  _prevState: AccountPasswordActionState | null,
  formData: FormData,
) {
  const session = await requireSession("/account/password");
  const locale = await getServerLocale();
  const tr = (key: string, vars?: Record<string, string | number>) => t(key, locale, vars);
  const input = {
    currentPassword: String(formData.get("currentPassword") ?? ""),
    newPassword: String(formData.get("newPassword") ?? ""),
    confirmPassword: String(formData.get("confirmPassword") ?? ""),
  };

  let attempt: Awaited<ReturnType<typeof reservePasswordChangeAttempt>> = null;
  try {
    // What can be refused without the current password — a mismatched confirmation, the password policy, the
    // temporary password typed again — is refused first and costs no attempt.
    const refused = await precheckPasswordChange(input, session);
    if (refused) return { error: refused } satisfies AccountPasswordActionState;

    // Every check of the current password counts, so an open session (a stolen cookie, an unattended browser)
    // cannot guess it here without limit — nor saturate the bcrypt pool. Only a wrong one is charged.
    attempt = await reservePasswordChangeAttempt(session.userId);
    if (!attempt) {
      return { error: tr("accountPasswordPage.action.tooManyAttempts") } satisfies AccountPasswordActionState;
    }

    const result = await changePassword(input, session);
    const reservation = attempt;
    attempt = null;
    await reservation.settle(!result.success && result.reason === "currentPasswordIncorrect");

    if (!result.success) {
      return {
        error: result.error ?? tr("accountPasswordPage.action.errorFallback"),
      } satisfies AccountPasswordActionState;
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
    // Same Secure decision the login route makes. Server actions have no Request
    // object, so hand isRequestHttps the incoming headers plus the configured
    // public origin — that keeps proxy handling (x-forwarded-proto) in one place
    // instead of a weaker inline copy.
    const headerList = await headers();
    const forwardedProto = headerList.get("x-forwarded-proto");
    const cookieSecure = isRequestHttps(
      new Request(config.app.baseUrl ?? "http://localhost", {
        headers: forwardedProto ? { "x-forwarded-proto": forwardedProto } : {},
      }),
    );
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

    return {
      success: tr("accountPasswordPage.action.success"),
    } satisfies AccountPasswordActionState;
  } catch (error) {
    // A failure that is not about the current password (a revoked session, a database fault) costs no attempt.
    await attempt?.settle(false);
    if (error instanceof ZodError) {
      // Input validation: say what is wrong in the user's language, not the validator's JSON.
      const mismatch = error.issues.some((issue) => issue.path.includes("confirmPassword"));
      return {
        error: tr(mismatch ? "accountPasswordPage.action.mismatch" : "accountPasswordPage.action.invalidInput"),
      } satisfies AccountPasswordActionState;
    }
    return {
      error: getErrorMessage(error, tr("accountPasswordPage.action.errorFallback")),
    } satisfies AccountPasswordActionState;
  }
}
