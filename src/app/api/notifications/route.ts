import { apiCopy } from "@/lib/i18n/api-copy";
import { NextResponse } from "next/server";

import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { idQuerySchema, parseSearchParams } from "@/lib/http/parse-search-params";
import { applyInboxAction, inboxActionSchema, inboxQuerySchema, readInbox } from "@/lib/notification/inbox-actions";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withApiRoute(
    request,
    { requireAuth: true, errorMessage: apiCopy("apiCopy.failed.to.fetch.notifications.eb5f4282") },
    async ({ session }) => NextResponse.json(await readInbox(session, parseSearchParams(request, inboxQuerySchema))),
  );
}

export async function PATCH(request: Request) {
  return withApiRoute(
    request,
    {
      requireAuth: true,
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
      bodySchema: inboxActionSchema,
    },
    async ({ session, body }) => NextResponse.json(await applyInboxAction(session, body)),
  );
}

export async function DELETE(request: Request) {
  return withApiRoute(
    request,
    {
      requireAuth: true,
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: apiCopy("apiCopy.failed.to.delete.notification.9e1b8991"),
    },
    async ({ session }) => {
      const { id: notificationId } = parseSearchParams(request, idQuerySchema);
      return NextResponse.json(await applyInboxAction(session, { action: "delete", notificationId }));
    },
  );
}
