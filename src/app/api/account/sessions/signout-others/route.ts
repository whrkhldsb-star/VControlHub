import { z } from "zod";

import { withApiRoute } from "@/lib/auth/api-guard";
import { signOutOtherDevices } from "@/lib/auth/user-sessions";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { jsonResponse } from "@/lib/http/json-response";
import { apiCopy } from "@/lib/i18n/api-copy";
import { createLogger } from "@/lib/logging";
import { getClientIp } from "@/lib/rate-limit";
import { publishSignInSignout } from "@/lib/ws/session-signout";

const logger = createLogger("auth:signout-others");

/**
 * POST /api/account/sessions/signout-others — sign out every listed device of this account but the one in use,
 * each as its own sign-out would. Unlike "sign out everywhere" this one stays signed in and API tokens stay valid.
 */
export async function POST(request: Request) {
  return withApiRoute(request, {
    requireAuth: true,
    rateLimit: GENERAL_WRITE_LIMIT,
    bodySchema: z.undefined(),
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
  }, async ({ session }) => {
    const { sids } = await signOutOtherDevices({ session, ip: getClientIp(request) });
    try {
      for (const sid of sids) publishSignInSignout(session.userId, sid);
    } catch (error) {
      // The revocations are durable: what those devices opened closes at its next periodic check instead.
      logger.warn("device sign-out socket teardown unavailable", error);
    }
    return jsonResponse({ signedOut: sids.length });
  });
}
