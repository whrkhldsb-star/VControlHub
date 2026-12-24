import type { NextResponse } from "next/server";
import { config } from "@/lib/config/env";
import { hostPrefixedCookieName } from "./cookie-prefix";
import { generateCsrfToken, getCsrfCookieName } from "./csrf";
import { getPending2faCookieName, getSessionCookieName } from "./session";

/** How long the ticket between the password and the second factor is good for. */
const PENDING_LOGIN_SECONDS = 5 * 60;

/**
 * The three cookies of a sign-in. On HTTPS each is written under its `__Host-` name where that is allowed; the plain
 * name is then expired, or a cookie left there would live on. Attributes have to be the same whenever a cookie is
 * written or expired: a browser takes others for another cookie.
 */
type LoginCookie = { name: () => string; httpOnly: boolean; prefix: () => boolean };
/** An owner's own cookie name is used as it is. */
const SESSION: LoginCookie = { name: getSessionCookieName, httpOnly: true, prefix: () => !config.auth.sessionCookieName };
/** Readable, because the page sends it back in a header. */
const CSRF: LoginCookie = { name: getCsrfCookieName, httpOnly: false, prefix: () => true };
const PENDING: LoginCookie = { name: getPending2faCookieName, httpOnly: true, prefix: () => true };

type Life = { maxAge: number } | { expires: Date };

/** Writes the cookie, or with an empty value expires it, under both names it can have. */
function put(response: NextResponse, cookie: LoginCookie, secure: boolean, value: string, life: Life) {
  const plain = cookie.name(), name = hostPrefixedCookieName(plain, secure, cookie.prefix());
  const attributes = { httpOnly: cookie.httpOnly, sameSite: "lax" as const, secure, path: "/" };
  response.cookies.set(name, value, { ...attributes, ...life });
  if (name !== plain) response.cookies.set(plain, "", { ...attributes, maxAge: 0 });
}

export function setSessionCookie(response: NextResponse, token: string, secure: boolean, life: Life) {
  put(response, SESSION, secure, token, life);
}

export function setPendingLoginCookie(response: NextResponse, token: string, secure: boolean) {
  put(response, PENDING, secure, token, { maxAge: PENDING_LOGIN_SECONDS });
}

/** A finished sign-in: the session with its CSRF token, and no pending ticket any more. */
export function setSignInCookies(response: NextResponse, token: string, secure: boolean, maxAge: number) {
  setSessionCookie(response, token, secure, { maxAge });
  put(response, CSRF, secure, generateCsrfToken(), { maxAge });
  put(response, PENDING, secure, "", { maxAge: 0 });
}

export function clearSessionCookie(response: NextResponse, secure: boolean) {
  put(response, SESSION, secure, "", { maxAge: 0 });
}

/** Expires every cookie a sign-in can set. */
export function clearAuthCookies(response: NextResponse, secure: boolean) {
  for (const cookie of [SESSION, CSRF, PENDING]) put(response, cookie, secure, "", { maxAge: 0 });
}
