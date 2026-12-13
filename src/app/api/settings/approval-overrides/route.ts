import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import {
  approvalPolicyOverrideBodySchema,
  createApprovalPolicyOverride,
  listApprovalPolicyOverrides,
} from "@/lib/command/approval-policy-overrides-service";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "user:manage",
      rateLimit: GENERAL_READ_LIMIT,
      optionalTokenPermissions: ["team:manage", "ai:ops:manage"],
    },
    async ({ session }) => {
      const data = await listApprovalPolicyOverrides(session);
      return jsonResponse(data);
    },
  );
}

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "user:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: approvalPolicyOverrideBodySchema,
      optionalTokenPermissions: ["team:manage", "ai:ops:manage"],
    },
    async ({ session, body }) => {
      const override = await createApprovalPolicyOverride(body, session);
      return jsonResponse({ override }, { status: 201 });
    },
  );
}
