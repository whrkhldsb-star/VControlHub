import type { NextResponse } from "next/server";
import { config } from "@/lib/config/env";
import { hostPrefixedCookieName } from "./cookie-prefix";
import { getCsrfCookieName } from "./csrf";
import { getPending2faCookieName, getSessionCookieName } from "./session";

export function clearPendingLogin(response: NextResponse, secure: boolean) {
  const base = getPending2faCookieName();
  const host = hostPrefixedCookieName(base, secure);
  response.cookies.set(base, "", { httpOnly: true, sameSite: "lax", secure, path: "/", maxAge: 0 });
  if (secure && host !== base) {
    response.cookies.set(host, "", { httpOnly: true, sameSite: "lax", secure: true, path: "/", maxAge: 0 });
  }
}

/**
 * Expire every cookie login can set: the session, `csrf_token` and the pending second-factor ticket. Attributes must
 * match how each cookie was set, or the browser treats the clear as a different cookie and keeps the original;
 * `csrf_token` is the one exception on httpOnly, because login sets it readable for the JS header.
 */
export function clearAuthCookies(response: NextResponse, secure: boolean) {
  const baseSessionName = getSessionCookieName();
  const hostSessionName = hostPrefixedCookieName(baseSessionName, secure, !config.auth.sessionCookieName);
  const baseCsrfName = getCsrfCookieName();
  const hostCsrfName = hostPrefixedCookieName(baseCsrfName, secure);
  response.cookies.set(baseSessionName, "", { httpOnly: true, sameSite: "lax", secure, path: "/", maxAge: 0 });
  if (secure && hostSessionName !== baseSessionName) {
    response.cookies.set(hostSessionName, "", { httpOnly: true, sameSite: "lax", secure: true, path: "/", maxAge: 0 });
  }
  response.cookies.set(baseCsrfName, "", { httpOnly: false, sameSite: "lax", secure, path: "/", maxAge: 0 });
  if (secure && hostCsrfName !== baseCsrfName) {
    response.cookies.set(hostCsrfName, "", { httpOnly: false, sameSite: "lax", secure: true, path: "/", maxAge: 0 });
  }
  clearPendingLogin(response, secure);
}
