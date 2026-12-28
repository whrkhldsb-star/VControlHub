import { describe, expect, it } from "vitest";
import { decideCommandApproval } from "../approval-policy";
import { DEFAULT_APPROVAL_POLICIES, FAIL_CLOSED_APPROVAL_POLICIES } from "@/lib/settings/command-policy";

describe("decideCommandApproval", () => {
  it.each([
    ["always", "never", "low", true, "policy_always"],
    ["high_risk", "never", "medium", false, "policy_low_risk"],
    ["high_risk", "never", "high", true, "risk_acknowledgement"],
    ["never", "never", "critical", false, "policy_never"],
    ["never", "high_risk", "high", true, "risk_high"],
    ["never", "always", "low", true, "policy_always"],
  ] as const)("combines token %s with target policy %s for %s risk", (tokenApprovalMode, commandApprovalPolicy, riskLevel, requiresApproval, reason) => {
    const facts = {
      origin: "API" as const, policies: { ...DEFAULT_APPROVAL_POLICIES, commandApprovalPolicy },
      tokenApprovalMode, riskLevel, submitterMayExecute: true,
    };
    expect(decideCommandApproval(facts)).toMatchObject({ requiresApproval, reason });
    expect(decideCommandApproval({ ...facts, submitterMayExecute: false })).toMatchObject({ requiresApproval: true, reason: "no_execute_permission" });
    expect(decideCommandApproval({ ...facts, requestedReview: true })).toMatchObject({ requiresApproval: true, reason: "requested" });
  });

  it("always requires approval when submitter lacks command:execute", () => {
    const result = decideCommandApproval({
      policies: { ...DEFAULT_APPROVAL_POLICIES, commandApprovalPolicy: "never" },
      origin: "USER_UI",
      riskLevel: "low",
      submitterMayExecute: false,
      requestedReview: false,
    });
    expect(result.requiresApproval).toBe(true);
    expect(result.reason).toBe("no_execute_permission");
  });

  it("respects voluntary review request even under policy=never", () => {
    const result = decideCommandApproval({
      policies: { ...DEFAULT_APPROVAL_POLICIES, commandApprovalPolicy: "never" },
      origin: "USER_UI",
      riskLevel: "low",
      submitterMayExecute: true,
      requestedReview: true,
    });
    expect(result.requiresApproval).toBe(true);
    expect(result.reason).toBe("requested");
  });

  it("enforces high_risk and always policies even when caller requests direct run", () => {
    const lowUnderHighRisk = decideCommandApproval({
      policies: { ...DEFAULT_APPROVAL_POLICIES, commandApprovalPolicy: "high_risk" },
      origin: "USER_UI",
      riskLevel: "low",
      submitterMayExecute: true,
      requestedReview: false,
    });
    expect(lowUnderHighRisk.requiresApproval).toBe(false);

    const highUnderHighRisk = decideCommandApproval({
      policies: { ...DEFAULT_APPROVAL_POLICIES, commandApprovalPolicy: "high_risk" },
      origin: "USER_UI",
      riskLevel: "high",
      submitterMayExecute: true,
      requestedReview: false,
    });
    expect(highUnderHighRisk.requiresApproval).toBe(true);
    expect(highUnderHighRisk.reason).toBe("risk_high");

    const lowUnderAlways = decideCommandApproval({
      policies: FAIL_CLOSED_APPROVAL_POLICIES,
      origin: "USER_UI",
      riskLevel: "low",
      submitterMayExecute: true,
      requestedReview: false,
    });
    expect(lowUnderAlways.requiresApproval).toBe(true);
    expect(lowUnderAlways.reason).toBe("policy_always");
  });

  it("exempts PLAYBOOK origin and resolves inherit for AI and DEPLOYMENT", () => {
    expect(
      decideCommandApproval({
        policies: FAIL_CLOSED_APPROVAL_POLICIES,
        origin: "PLAYBOOK",
        riskLevel: "critical",
        submitterMayExecute: false,
      }).requiresApproval,
    ).toBe(false);

    const aiInherit = decideCommandApproval({
      policies: { ...DEFAULT_APPROVAL_POLICIES, commandApprovalPolicy: "always", aiCommandApprovalPolicy: "inherit" },
      origin: "AI_CHAT",
      riskLevel: "low",
      submitterMayExecute: true,
    });
    expect(aiInherit.requiresApproval).toBe(true);
    expect(aiInherit.effectivePolicy).toBe("always");
  });
});
