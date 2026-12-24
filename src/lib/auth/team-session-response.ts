import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import { isRequestHttps } from "@/lib/http/request-https";
import { readPrefixedCookieFromStore } from "./cookie-prefix";
import { setSessionCookie } from "./login-cookies";
import { getSessionCookieName, reissueSessionForTeam } from "./session";

/** Rotate this browser's signed cookie after a validated customer change. */
export async function teamSessionResponse(
  request: Request,
  teamId: string | null,
  body: Record<string, unknown>,
): Promise<NextResponse> {
  const current = readPrefixedCookieFromStore(await cookies(), getSessionCookieName());
  const response = NextResponse.json(body);
  // Bearer-token callers (e.g. admin automation) have no browser session cookie
  // to rotate; return the committed JSON payload instead of failing with 401.
  if (!current) return response;
  const { token, maxAge } = await reissueSessionForTeam(current, teamId);
  setSessionCookie(response, token, isRequestHttps(request), { maxAge });
  return response;
}
