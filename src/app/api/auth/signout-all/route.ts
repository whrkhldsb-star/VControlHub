import { NextResponse } from "next/server";
import { z } from "zod";

import { bumpUserSessionEpoch } from "@/lib/auth/session";
import { clearAuthCookies } from "@/lib/auth/login-cookies";
import { accountSecurityAuditTeam, auditUserAction } from "@/lib/auth/audit-log";
import { withApiRoute } from "@/lib/auth/api-guard";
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
 * authenticated account itself through the browser API client.
 */
const signoutAllBodySchema = z.undefined();

export async function POST(request: Request) {
  return withApiRoute(
    request,
    { requireAuth: true, bodySchema: signoutAllBodySchema, rateLimit: GENERAL_WRITE_LIMIT },
    async ({ session }) => {
      // The account's API tokens are revoked with its sessions; the number is reported, not swallowed.
      const { revokedApiTokens } = await bumpUserSessionEpoch(session.userId);
      try {
        publishUserSignoutAll(session.userId);
      } catch (error) {
        logger.warn("signout-all socket teardown unavailable", error);
      }
      await auditUserAction(
        session.userId,
        "auth.signout_all",
        { username: session.username, ip: getClientIp(request), revokedApiTokens },
        "WARNING",
        accountSecurityAuditTeam(session),
      );

      // Clear this browser's cookies too, so the acting device lands on the login
      // screen instead of riding its now-invalid token into a 401 on the next navigation.
      const response = NextResponse.json({ success: true, revokedApiTokens });
      clearAuthCookies(response, isRequestHttps(request));
      return response;
    },
  );
}
