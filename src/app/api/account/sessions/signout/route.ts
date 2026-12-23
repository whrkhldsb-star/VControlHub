import { z } from "zod";

import { withApiRoute } from "@/lib/auth/api-guard";
import { signOutDevice } from "@/lib/auth/user-sessions";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { jsonResponse } from "@/lib/http/json-response";
import { apiCopy } from "@/lib/i18n/api-copy";
import { createLogger } from "@/lib/logging";
import { getClientIp } from "@/lib/rate-limit";
import { publishSignInSignout } from "@/lib/ws/session-signout";

const logger = createLogger("auth:signout-device");
const bodySchema = z.object({ id: z.string().min(1).max(64) }).strict();

/**
 * POST /api/account/sessions/signout { id } — sign out one other device of this account, as its own sign-out
 * would: its cookie stops being accepted everywhere, and what it opened (notification socket, terminals, remote
 * desktops, detached shells) closes now. The id is in the body, not the path, to keep it out of access logs.
 */
export async function POST(request: Request) {
  return withApiRoute(request, {
    requireAuth: true,
    rateLimit: GENERAL_WRITE_LIMIT,
    bodySchema,
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
  }, async ({ session, body }) => {
    const { sid } = await signOutDevice({ session, ip: getClientIp(request) }, body.id);
    try {
      publishSignInSignout(session.userId, sid);
    } catch (error) {
      // The revocation is durable: what the device opened closes at its next periodic check instead.
      logger.warn("device sign-out socket teardown unavailable", error);
    }
    return jsonResponse({ signedOut: 1 });
  });
}
