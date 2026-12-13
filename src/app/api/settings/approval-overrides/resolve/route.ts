import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import {
  approvalPolicyOverrideResolveSchema,
  resolveApprovalPolicyPreviewForAdmin,
} from "@/lib/command/approval-policy-overrides-service";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "user:manage",
      rateLimit: GENERAL_READ_LIMIT,
      bodySchema: approvalPolicyOverrideResolveSchema,
      optionalTokenPermissions: ["team:manage", "ai:ops:manage"],
    },
    async ({ session, body }) => {
      const result = await resolveApprovalPolicyPreviewForAdmin(body.serverIds, session);
      return jsonResponse(result);
    },
  );
}
