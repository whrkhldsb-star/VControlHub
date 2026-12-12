import { NextResponse } from "next/server";
import { apiCopy } from "@/lib/i18n/api-copy";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { patchPermissionsSchema } from "@/lib/user/permission-grants";
import { getUserPermissions, permissionQuerySchema, updateUserPermissions } from "@/lib/user/permissions";

export const dynamic = "force-dynamic";

/**
 * Platform administrators view and change one account: whether it is a
 * platform administrator or a customer account (customer + identity
 * template), and which of its customer's servers and storage paths it is
 * narrowed to.
 */

const PERMISSION_CONFIG_BODY_LIMIT = 4 * 1024 * 1024;

export async function GET(request: Request) {
  return withApiRoute(request, { permission: "user:manage" }, async () => {
    const query = parseSearchParams(request, permissionQuerySchema);
    return NextResponse.json(await getUserPermissions(query));
  });
}

export async function PATCH(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "user:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      maxBodyBytes: PERMISSION_CONFIG_BODY_LIMIT,
      errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
      bodySchema: patchPermissionsSchema,
    },
    async ({ session, body }) => {
      // An administrator cannot demote itself or edit its own resource scope.
      if (body.userId === session.userId) {
        return NextResponse.json({ error: apiCopy("apiCopy.cannot.modify.your.own.permissions.4a69d473") }, { status: 403 });
      }
      const version = await updateUserPermissions(session, body);
      return NextResponse.json({ success: true, version });
    },
  );
}
