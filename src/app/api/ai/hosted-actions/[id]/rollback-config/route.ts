/**
 * POST /api/ai/hosted-actions/[id]/rollback-config
 *
 * Proposes a one-click restore of the backup a completed AI `modify_config` kept: creates a `rollback_config`
 * hosted action, PENDING_APPROVAL, that the requester then confirms on its card (layered approval policy,
 * RBAC and SoD apply there). Nothing runs from this request. CSRF is enforced for every mutating API request
 * by the proxy; the guard checks the session (or token) permissions and the route rate limit, and the service
 * scopes the source action to the caller and the selected customer.
 */

import { requestConfigRollback } from "@/lib/ai/hosted-config-rollback";
import { hostedConfigRollbackSchema } from "@/lib/ai/schema";
import { apiCopy } from "@/lib/i18n/api-copy";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withApiRoute(
    request,
    {
      permission: "ai:chat",
      optionalTokenPermissions: ["server:ssh", "command:create"],
      rateLimit: GENERAL_WRITE_LIMIT,
      errorStatus: 400,
      errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
      bodySchema: hostedConfigRollbackSchema,
    },
    async ({ session, body }) => {
      const { id } = await params;
      const result = await requestConfigRollback(id, session, { force: body.force, reason: body.reason });
      return jsonResponse(
        { success: true, created: result.created, action: result.action },
        { status: result.created ? 201 : 200 },
      );
    },
  );
}
