import { withApiRoute } from "@/lib/auth/api-guard";
import { requestSeenFrom } from "@/lib/auth/request-device";
import { listSignedInDevices } from "@/lib/auth/user-sessions";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { jsonResponse } from "@/lib/http/json-response";
import { apiCopy } from "@/lib/i18n/api-copy";

/** GET /api/account/sessions — the devices this account is signed in on, the one in use first. Browser sessions only. */
export async function GET(request: Request) {
  return withApiRoute(request, {
    requireAuth: true,
    rateLimit: GENERAL_READ_LIMIT,
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
  }, async ({ session }) => jsonResponse(await listSignedInDevices(session, requestSeenFrom(request)), {
    headers: { "Cache-Control": "no-store" },
  }));
}
