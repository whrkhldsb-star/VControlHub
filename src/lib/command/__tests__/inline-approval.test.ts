import { describe, expect, it } from "vitest";
import { inlineCommandDecision, type AiCommandCapabilities } from "../inline-approval";

const operator: AiCommandCapabilities = {
  canExecute: true,
  canApprove: false,
  isPlatformAdmin: false,
  selfReviewPolicy: "platform_admins",
  aiCommandPolicy: "high_risk",
};

describe("confirming an AI command", () => {
  it("sends high, critical and denylisted commands for approval under high_risk", () => {
    expect(inlineCommandDecision(operator, "medium")).toBe("REQUESTER_CONFIRMED");
    expect(inlineCommandDecision(operator, "high")).toBeUndefined();
    expect(inlineCommandDecision(operator, "critical")).toBeUndefined();
    expect(inlineCommandDecision(operator, "low", true)).toBeUndefined();
  });

  it("records the requester's confirmation under never even for a denylisted command", () => {
    const caps = { ...operator, aiCommandPolicy: "never" } as const;
    expect(inlineCommandDecision(caps, "high")).toBe("REQUESTER_CONFIRMED");
    expect(inlineCommandDecision(caps, "critical", true)).toBe("REQUESTER_CONFIRMED");
  });

  it("requires an administrator or an explicitly permitted approver to satisfy always on their own", () => {
    const caps = { ...operator, aiCommandPolicy: "always" } as const;
    expect(inlineCommandDecision(caps, "low")).toBeUndefined();
    expect(inlineCommandDecision({ ...caps, isPlatformAdmin: true }, "low")).toBe("SELF_REVIEW");
    expect(inlineCommandDecision({ ...caps, canApprove: true }, "low")).toBeUndefined();
    expect(inlineCommandDecision({ ...caps, selfReviewPolicy: "approvers" }, "low")).toBeUndefined();
    expect(inlineCommandDecision({ ...caps, canApprove: true, selfReviewPolicy: "approvers" }, "low")).toBe("SELF_REVIEW");
  });

  it("requires execution permission even when the requester may approve their own commands", () => {
    const caps = { ...operator, canExecute: false, aiCommandPolicy: "never" } as const;
    expect(inlineCommandDecision(caps, "low")).toBeUndefined();
    expect(inlineCommandDecision({ ...caps, isPlatformAdmin: true }, "low")).toBeUndefined();
    expect(inlineCommandDecision({ ...caps, canApprove: true, selfReviewPolicy: "approvers" }, "low")).toBeUndefined();
  });
});
