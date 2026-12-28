import { apiCopy } from "@/lib/i18n/api-copy";

import { withApiRoute } from "@/lib/auth/api-guard";
import { tokenRoutePermissions } from "@/lib/auth/token-route-permissions";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { idQuerySchema, parseSearchParams } from "@/lib/http/parse-search-params";
import { applyInboxAction, inboxActionSchema, inboxQuerySchema, readInbox } from "@/lib/notification/inbox-actions";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";
const tokenPermissions = tokenRoutePermissions["/api/notifications"];

export async function GET(request: Request) {
  return withApiRoute(
    request,
    { requireAuth: true, tokenPermissions, errorMessage: apiCopy("apiCopy.failed.to.fetch.notifications.eb5f4282") },
    async ({ session }) => jsonResponse(await readInbox(session, parseSearchParams(request, inboxQuerySchema))),
  );
}

export async function PATCH(request: Request) {
  return withApiRoute(
    request,
    {
      requireAuth: true,
      tokenPermissions,
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
      bodySchema: inboxActionSchema,
    },
    async ({ session, body }) => jsonResponse(await applyInboxAction(session, body)),
  );
}

export async function DELETE(request: Request) {
  return withApiRoute(
    request,
    {
      requireAuth: true,
      tokenPermissions,
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: apiCopy("apiCopy.failed.to.delete.notification.9e1b8991"),
    },
    async ({ session }) => {
      const { id: notificationId } = parseSearchParams(request, idQuerySchema);
      return jsonResponse(await applyInboxAction(session, { action: "delete", notificationId }));
    },
  );
}
