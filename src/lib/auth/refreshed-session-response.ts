/**
 * Re-mint the caller's session cookie after a security-posture change.
 *
 * 2FA changes retire every session atomically with the credential mutation.
 * Refresh this browser only against the state installed by that mutation;
 * another revocation between the write and this response must still win.
 */
import { NextResponse } from "next/server";

import {
  createSessionToken,
  getSessionCookieName,
  verifiedSessionExpiresAt,
  verifiedSessionSignIn,
  type SessionPayload,
  type SessionCredentialBinding,
} from "@/lib/auth/session";
import { hostPrefixedCookieName } from "@/lib/auth/cookie-prefix";
import { config } from "@/lib/config/env";
import { isRequestHttps } from "@/lib/http/request-https";

export async function refreshedSessionResponse(
  session: SessionPayload,
  request: Request,
  body: Record<string, unknown>,
  credentialBinding: SessionCredentialBinding,
): Promise<NextResponse> {
  const expiresAt = verifiedSessionExpiresAt(session);
  const cookie = { httpOnly: true, sameSite: "lax" as const, secure: isRequestHttps(request), path: "/" };
  const baseName = getSessionCookieName();
  const writeName = hostPrefixedCookieName(baseName, cookie.secure, !config.auth.sessionCookieName);
  const signedOut = () => {
    const response = NextResponse.json({ ...body, requiresLogin: true });
    response.cookies.set(baseName, "", { ...cookie, maxAge: 0 });
    if (writeName !== baseName) response.cookies.set(writeName, "", { ...cookie, maxAge: 0 });
    return response;
  };
  if (!expiresAt || expiresAt <= Date.now()) return signedOut();
  // Same sign-in, same identity: the device keeps its entry in the account's list.
  const refreshedToken = await createSessionToken(session, { credentialBinding, expiresAt, sessionId: verifiedSessionSignIn(session)?.sid });
  if (expiresAt <= Date.now()) return signedOut();
  const response = NextResponse.json(body);
  response.cookies.set(writeName, refreshedToken, { ...cookie, expires: new Date(expiresAt) });
  if (writeName !== baseName) {
    response.cookies.set(baseName, "", { ...cookie, maxAge: 0 });
  }
  return response;
}
