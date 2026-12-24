/**
 * Re-mint the caller's session cookie after a security-posture change.
 *
 * A new password and every 2FA change retire all sessions atomically with the credential mutation.
 * Refresh this browser only against the state installed by that mutation;
 * another revocation between the write and this response must still win.
 */
import { NextResponse } from "next/server";

import {
  createSessionToken,
  verifiedSessionExpiresAt,
  verifiedSessionSignIn,
  type SessionPayload,
  type SessionCredentialBinding,
} from "@/lib/auth/session";
import { isRequestHttps } from "@/lib/http/request-https";
import { clearSessionCookie, setSessionCookie } from "./login-cookies";

export async function refreshedSessionResponse(
  session: SessionPayload,
  request: Request,
  body: Record<string, unknown>,
  credentialBinding: SessionCredentialBinding,
): Promise<NextResponse> {
  const expiresAt = verifiedSessionExpiresAt(session);
  const secure = isRequestHttps(request);
  // Same sign-in, same identity: the device keeps its entry in the account's list, and its original end.
  const token = expiresAt && expiresAt > Date.now()
    ? await createSessionToken(session, { credentialBinding, expiresAt, sessionId: verifiedSessionSignIn(session)?.sid })
    : null;
  if (!token || !expiresAt || expiresAt <= Date.now()) {
    const response = NextResponse.json({ ...body, requiresLogin: true });
    clearSessionCookie(response, secure);
    return response;
  }
  const response = NextResponse.json(body);
  setSessionCookie(response, token, secure, { expires: new Date(expiresAt) });
  return response;
}
