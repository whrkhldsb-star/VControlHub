import { z } from "zod";
import { withApiRoute } from "@/lib/auth/api-guard";
import { tokenRoutePermissions } from "@/lib/auth/token-route-permissions";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { ForbiddenError } from "@/lib/errors";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { getServerOperationTargets } from "@/lib/server/inventory";
import { jsonResponse } from "@/lib/http/json-response";

const targetsQuery = z.object({
  kind: z.enum(["command", "batch", "deployment"]),
  query: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).max(1_000_000).optional(),
});

export async function GET(request: Request) {
  return withApiRoute(request, {
    requireAuth: true,
    tokenPermissions: tokenRoutePermissions["/api/servers/operation-targets"],
    optionalTokenPermissions: ["deploy:run", "command:create", "server:write"],
    rateLimit: GENERAL_READ_LIMIT,
    querySchema: targetsQuery,
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
  }, async ({ session, query: { kind, ...input } }) => {
    const canOperate = kind === "deployment"
      ? sessionHasPermission(session, "deploy:run")
      : kind === "command"
        ? sessionHasPermission(session, "command:create")
        : sessionHasPermission(session, "server:write");
    if (!sessionHasPermission(session, "server:read") || !canOperate) {
      throw new ForbiddenError(apiCopy("apiCopy.insufficient.permissions.37e6815b"));
    }
    const targets = await getServerOperationTargets(session, kind === "deployment" ? "command" : kind, input);
    return jsonResponse(targets, { headers: { "Cache-Control": "private, no-store" } });
  });
}
