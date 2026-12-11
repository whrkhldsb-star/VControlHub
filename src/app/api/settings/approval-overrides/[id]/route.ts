import { NextResponse } from "next/server";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import {
  approvalPolicyOverrideDeleteSchema,
  approvalPolicyOverridePatchSchema,
  deleteApprovalPolicyOverride,
  updateApprovalPolicyOverride,
} from "@/lib/command/approval-policy-overrides-service";

export const dynamic = "force-dynamic";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withApiRoute(
    request,
    {
      permission: "user:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: approvalPolicyOverridePatchSchema,
      optionalTokenPermissions: ["team:manage", "ai:ops:manage"],
    },
    async ({ session, body }) => {
      const { id } = await context.params;
      const override = await updateApprovalPolicyOverride(id, body, session);
      return NextResponse.json({ override });
    },
  );
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withApiRoute(
    request,
    {
      permission: "user:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: approvalPolicyOverrideDeleteSchema,
      optionalTokenPermissions: ["team:manage", "ai:ops:manage"],
    },
    async ({ session, body }) => {
      const { id } = await context.params;
      const result = await deleteApprovalPolicyOverride(id, body.expectedVersion, session);
      return NextResponse.json(result);
    },
  );
}
