import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import { config } from "@/lib/config/env";
import { isRequestHttps } from "@/lib/http/request-https";
import { hostPrefixedCookieName } from "./cookie-prefix";
import { getSessionCookieName, reissueSessionForTeam } from "./session";

/** Rotate this browser's signed cookie after a validated customer change. */
export async function teamSessionResponse(
  request: Request,
  teamId: string | null,
  body: Record<string, unknown>,
): Promise<NextResponse> {
  const baseName = getSessionCookieName();
  const hostName = baseName.startsWith("__Host-") ? baseName : `__Host-${baseName}`;
  const store = await cookies();
  const current = store.get(hostName)?.value ?? store.get(baseName)?.value;
  // Bearer-token callers (e.g. admin automation) have no browser session cookie
  // to rotate; return the committed JSON payload instead of failing with 401.
  if (!current) return NextResponse.json(body);
  const rotated = await reissueSessionForTeam(current, teamId);
  const response = NextResponse.json(body);
  const cookieSecure = isRequestHttps(request);
  const writeName = hostPrefixedCookieName(baseName, cookieSecure, !config.auth.sessionCookieName);
  response.cookies.set(writeName, rotated.token, {
    httpOnly: true,
    sameSite: "lax",
    secure: cookieSecure,
    path: "/",
    maxAge: rotated.maxAge,
  });
  if (writeName !== baseName) {
    response.cookies.set(baseName, "", {
      httpOnly: true,
      sameSite: "lax",
      secure: cookieSecure,
      path: "/",
      maxAge: 0,
    });
  }
  return response;
}
