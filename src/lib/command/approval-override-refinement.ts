import type { z } from "zod";
import type { ApprovalPolicyOverrideRule } from "./approval-policy";

type OverrideFields = Omit<ApprovalPolicyOverrideRule, "id" | "version" | "description">;

export function refineApprovalOverride(data: OverrideFields, ctx: z.RefinementCtx) {
  if (!data.teamId && !data.serverTag) {
    ctx.addIssue({
      code: "custom",
      message: "Select a customer or a policy tag (global scope is not allowed)",
      path: ["teamId"],
    });
  }
  const hasField =
    data.commandApprovalPolicy !== null ||
    data.aiCommandApprovalPolicy !== null ||
    data.deployApprovalPolicy !== null ||
    data.aiMaxAutomationMode !== null ||
    data.aiFullAutoAllowCritical === false;
  if (!hasField) {
    ctx.addIssue({
      code: "custom",
      message: "At least one policy override field must be set",
      path: ["commandApprovalPolicy"],
    });
  }
}
