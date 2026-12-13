import { sessionHasPermission } from "@/lib/auth/authorization";
import { ForbiddenError } from "@/lib/errors";
import { cancelFileOperationSchema } from "@/lib/files/schema";
import { withApiRoute } from "@/lib/auth/api-guard";
import { requestLocale } from "@/lib/settings/request-locale";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { fileOperationSchema } from "@/lib/files/operation-schema";
import { apiCopy } from "@/lib/i18n/api-copy";
import { enqueueFileOperation, listFileOperations, cancelFileOperation } from "@/lib/files/operation-requests";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";
// Its own words: the fallback was the preferences route's "Failed to save preferences".
const errorMessage = () => apiCopy("apiCopy.files.op.failed");

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      // Session-only guard here: the action-specific storage:write/delete
      // check below is the single permission gate for this route.
      requireAuth: true,
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: fileOperationSchema,
      errorMessage: errorMessage(),
    },
    async ({ session, body }) => {
      const allowed =
        body.action === "delete"
          ? sessionHasPermission(session, "storage:delete")
          : sessionHasPermission(session, "storage:write");
      if (!allowed)
        throw new ForbiddenError(apiCopy("apiCopy.files.op.denied"));
      return jsonResponse(await enqueueFileOperation(session, body, await requestLocale(request)), { status: 202 });
    },
  );
}

export async function GET(request: Request) {
  return withApiRoute(
    request,
    { permission: "storage:read", errorMessage: errorMessage() },
    async ({ session }) => {
      return jsonResponse(await listFileOperations(session), { headers: { "Cache-Control": "private, no-store" } });
    },
  );
}

export async function PATCH(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "storage:read",
      bodySchema: cancelFileOperationSchema,
      errorMessage: errorMessage(),
    },
    async ({ session, body }) => {
      return jsonResponse(await cancelFileOperation(session, body.id));
    },
  );
}
