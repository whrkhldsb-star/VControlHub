import type { NextResponse } from "next/server";
import { hostPrefixedCookieName } from "./cookie-prefix";
import { getPending2faCookieName } from "./session";

export function clearPendingLogin(response: NextResponse, secure: boolean) {
  const base = getPending2faCookieName();
  const host = hostPrefixedCookieName(base, secure);
  response.cookies.set(base, "", { httpOnly: true, sameSite: "lax", secure, path: "/", maxAge: 0 });
  if (secure && host !== base) {
    response.cookies.set(host, "", { httpOnly: true, sameSite: "lax", secure: true, path: "/", maxAge: 0 });
  }
}
