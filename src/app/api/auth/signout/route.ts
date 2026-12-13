import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { getApiSession } from "@/lib/auth/api-session";
import { readPrefixedCookieFromStore } from "@/lib/auth/cookie-prefix";
import { getPending2faCookieName, getSessionCookieName, revokePending2faToken, revokeSessionToken } from "@/lib/auth/session";
import { accountSecurityAuditTeam, auditUserAction } from "@/lib/auth/audit-log";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { isRequestHttps } from "@/lib/http/request-https";
import { clearAuthCookies } from "@/lib/auth/login-cookies";
import { createLogger } from "@/lib/logging";
import { getClientIp } from "@/lib/rate-limit";
import { publishSessionSignout } from "@/lib/ws/session-signout";

/**
 * POST /api/auth/signout — clears every auth cookie and redirects.
 * No request body expected; bodySchema enforces empty body.
 *
 * All three cookies login can set are cleared, not just the session:
 *  - the session cookie itself
 *  - `csrf_token`, which login/verify-login set with the session's own maxAge.
 *    Leaving it behind meant a shared browser kept a readable (non-HttpOnly)
 *    token from the previous user for up to the whole session TTL.
 *  - the pending-2FA cookie, so a signout mid-2FA does not leave a 5-minute
 *    ticket that still exchanges for a full session for that account. Its
 *    challenge is cancelled server-side too (`revokePending2faToken`): a copy
 *    of the cookie stops exchanging as well.
 *
 * A verified session cookie is first recorded in `revoked_session_ids`, so a
 * copy of it (replayed, or kept by a browser that ignored the clear) stops
 * verifying on every instance and across restarts. It is then announced as
 * signed out (see lib/ws/session-signout): its notification socket, remote
 * desktops, terminals and detached keep-alive shells close at once instead of
 * at their next periodic re-check, or, for a detached shell, never. Only this
 * cookie's: the account's other devices stay signed in, so `sessionEpoch` is
 * not advanced. Each step fails on its own: a database outage still tears
 * down the sockets and clears the cookies.
 *
 * What the browser is told follows what the server could confirm. When the
 * durable revocation (or the second-factor cancellation) could not be written,
 * this browser is still signed out, but a copy of the cookie would keep working
 * until it expires: a JSON caller gets 503 `{ signedOut: false, revoked: false,
 * revocationPending: true }` instead of a success, and a form post is
 * redirected with `x-session-revocation: pending`.
 */
const logger = createLogger("auth:signout");
const signoutBodySchema = z.undefined();

export async function POST(request: Request) {
  return withApiRoute(
    request,
    { bodySchema: signoutBodySchema, rateLimit: GENERAL_WRITE_LIMIT },
    async () => {
      const wantsJson = request.headers.get("accept")?.includes("application/json");
      const cookieSecure = isRequestHttps(request);
      // Next's cookie parser keeps the last value of a duplicate name. Capture
      // it once: verification, durable revocation and socket teardown must agree.
      const incoming = "cookies" in request ? (request as NextRequest).cookies : new NextRequest(request.url, { headers: request.headers }).cookies;
      const sessionToken = readPrefixedCookieFromStore(incoming, getSessionCookieName()) ?? null;
      const pendingToken = readPrefixedCookieFromStore(incoming, getPending2faCookieName());
      // Whether every server-side revocation this sign-out owes was durably
      // written. Unconfirmed is reported, never presented as a clean sign-out.
      let revocationConfirmed = true;

      if (pendingToken) {
        try {
          await revokePending2faToken(pendingToken);
        } catch (error) {
          revocationConfirmed = false;
          logger.error("signout could not cancel the pending second-factor challenge", error);
        }
      }

      let session: Awaited<ReturnType<typeof getApiSession>> = null;
      try {
        session = await getApiSession(sessionToken);
      } catch (error) {
        // The cookie could not be checked (database unavailable), so it could not be revoked either.
        if (sessionToken) revocationConfirmed = false;
        logger.warn("signout audit unavailable", error);
      }
      if (session?.userId) {
        // getApiSession verified this very cookie, so only a real session of this user is announced.
        if (sessionToken) {
          // Durable first, so a socket re-check racing the bus message
          // already sees the revocation.
          try {
            if (!await revokeSessionToken(sessionToken, session.userId)) revocationConfirmed = false;
          } catch (error) {
            revocationConfirmed = false;
            logger.error("signout revocation could not be persisted", error);
          }
          try {
            publishSessionSignout(session.userId, sessionToken);
          } catch (error) {
            logger.warn("signout socket teardown unavailable", error);
          }
        }
        try {
          await auditUserAction(
            session.userId,
            "auth.signout",
            {
              username: session.username ?? null,
              ip: getClientIp(request),
              ...(revocationConfirmed ? {} : { revocationPending: true }),
            },
            undefined,
            // A platform administrator's sign-out is a platform event, as their sign-in is (login route): filed under
            // the customer they had selected, it showed their address and times in that customer's audit log.
            accountSecurityAuditTeam(session),
          );
        } catch (error) {
          logger.warn("signout audit unavailable", error);
        }
      }

      const response = wantsJson
        ? revocationConfirmed
          ? NextResponse.json({ signedOut: true })
          : NextResponse.json(
            { signedOut: false, cookiesCleared: true, revoked: false, revocationPending: true, code: "DATABASE_ERROR" },
            { status: 503 },
          )
        : new NextResponse(null, {
          status: 303,
          headers: { location: "/login", ...(revocationConfirmed ? {} : { "x-session-revocation": "pending" }) },
        });
      clearAuthCookies(response, cookieSecure);
      return response;
    },
  );
}
