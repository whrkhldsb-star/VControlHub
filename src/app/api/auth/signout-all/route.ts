import { NextResponse } from "next/server";
import { z } from "zod";

import { getApiSession } from "@/lib/auth/api-session";
import { hostPrefixedCookieName } from "@/lib/auth/cookie-prefix";
import { bumpUserSessionEpoch, getPending2faCookieName, getSessionCookieName } from "@/lib/auth/session";
import { getCsrfCookieName } from "@/lib/auth/csrf";
import { config } from "@/lib/config/env";
import { auditUserAction } from "@/lib/audit/service";
import { withApiRoute } from "@/lib/http/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { isRequestHttps } from "@/lib/http/request-https";
import { createLogger } from "@/lib/logging";
import { getClientIp } from "@/lib/rate-limit";
import { publishUserSignoutAll } from "@/lib/ws/session-signout";

const logger = createLogger("auth:signout-all");

/**
 * POST /api/auth/signout-all — sign out of EVERY device for this account.
 *
 * Sessions are stateless signed cookies, so plain signout only clears this
 * browser; a cookie that leaked earlier keeps working until its TTL (up to 30
 * days for "remember me"). Advancing the account's session epoch revokes all
 * of them at once: every token was minted against the old epoch and stops
 * verifying on its next request.
 *
 * CSRF applies (not in the proxy exemption list), so the caller must be the
 * authenticated account itself via csrfFetch().
 */
const signoutAllBodySchema = z.undefined();

export async function POST(request: Request) {
  return withApiRoute(
    request,
    { requireAuth: true, bodySchema: signoutAllBodySchema, rateLimit: GENERAL_WRITE_LIMIT },
    async () => {
      const session = await getApiSession();
      if (!session?.userId) {
        return NextResponse.json({ success: false }, { status: 401 });
      }

      // The account's API tokens are revoked with its sessions; the number is reported, not swallowed.
      const { revokedApiTokens } = (await bumpUserSessionEpoch(session.userId)) ?? { revokedApiTokens: 0 };
      try {
        publishUserSignoutAll(session.userId);
      } catch (error) {
        logger.warn("signout-all socket teardown unavailable", error);
      }
      await auditUserAction(
        session.userId,
        "auth.signout_all",
        { username: session.username ?? null, ip: getClientIp(request), revokedApiTokens },
        "WARNING",
        // Platform event for an administrator, as sign-in is: not filed under the customer they had selected.
        session.roles?.includes("admin") ? null : session.currentTeamId,
      );

      // Clear this browser's cookies too (same attributes as /api/auth/signout)
      // so the acting device lands on the login screen instead of riding its
      // now-invalid token into a 401 on the next navigation.
      const response = NextResponse.json({ success: true, revokedApiTokens });
      const cookieSecure = isRequestHttps(request);
      const baseSessionName = getSessionCookieName();
      const hostSessionName = hostPrefixedCookieName(baseSessionName, cookieSecure, !config.auth.sessionCookieName);
      const baseCsrfName = getCsrfCookieName();
      const hostCsrfName = hostPrefixedCookieName(baseCsrfName, cookieSecure);
      const basePendingName = getPending2faCookieName();
      const hostPendingName = hostPrefixedCookieName(basePendingName, cookieSecure);
      response.cookies.set(baseSessionName, "", {
        httpOnly: true,
        sameSite: "lax",
        secure: cookieSecure,
        path: "/",
        maxAge: 0,
      });
      if (cookieSecure && hostSessionName !== baseSessionName) {
        response.cookies.set(hostSessionName, "", {
          httpOnly: true,
          sameSite: "lax",
          secure: true,
          path: "/",
          maxAge: 0,
        });
      }
      response.cookies.set(baseCsrfName, "", {
        httpOnly: false,
        sameSite: "lax",
        secure: cookieSecure,
        path: "/",
        maxAge: 0,
      });
      if (cookieSecure && hostCsrfName !== baseCsrfName) {
        response.cookies.set(hostCsrfName, "", {
          httpOnly: false,
          sameSite: "lax",
          secure: true,
          path: "/",
          maxAge: 0,
        });
      }
      response.cookies.set(basePendingName, "", {
        httpOnly: true,
        sameSite: "lax",
        secure: cookieSecure,
        path: "/",
        maxAge: 0,
      });
      if (cookieSecure && hostPendingName !== basePendingName) {
        response.cookies.set(hostPendingName, "", {
          httpOnly: true,
          sameSite: "lax",
          secure: true,
          path: "/",
          maxAge: 0,
        });
      }
      return response;
    },
  );
}
