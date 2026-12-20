import { describe, expect, it } from "vitest";

import { DEFAULT_APPROVAL_POLICIES, type ApprovalPolicySnapshot } from "@/lib/settings/command-policy";

import {
  applyTargetPolicyCeiling,
  decideAiAutoExecution,
  MAX_AUTO_MULTI_TARGETS,
  resolveEffectiveAutomationMode,
} from "../execution-mode";

const admin = { userId: "admin", roles: ["admin" as const], currentTeamId: "team_a" };
const platform: ApprovalPolicySnapshot = { ...DEFAULT_APPROVAL_POLICIES, aiCommandApprovalPolicy: "never" };

function decide(overrides: Partial<Parameters<typeof decideAiAutoExecution>[0]> = {}) {
  return decideAiAutoExecution({
    effectiveMode: "FULL_AUTO",
    actionType: "execute_command",
    effectiveRisk: "low",
    denylisted: false,
    policies: platform,
    submitterMayExecute: true,
    targetServerId: "s1",
    pinnedServerIds: [],
    hasSelectedCustomer: true,
    mutatingStepsThisTurn: 0,
    ...overrides,
  });
}

describe("target_policy_ceiling", () => {
  it("caps the effective mode by the targets' layered ceiling and says so", () => {
    const result = resolveEffectiveAutomationMode({
      requestedMode: "FULL_AUTO",
      expiresAt: new Date(Date.now() + 60_000),
      policies: platform,
      targetPolicies: { ...platform, aiMaxAutomationMode: "confirm" },
      session: admin,
    });
    expect(result.effectiveMode).toBe("ASSISTED");
    expect(result.reasons).toContain("target_policy_ceiling");
    expect(result.platformCeiling).toBe("FULL_AUTO");
  });

  it("does not report a target ceiling that does not lower the mode", () => {
    const result = resolveEffectiveAutomationMode({
      requestedMode: "AUTO",
      policies: platform,
      targetPolicies: { ...platform, aiMaxAutomationMode: "full_auto" },
      session: admin,
    });
    expect(result.effectiveMode).toBe("AUTO");
    expect(result.reasons).not.toContain("target_policy_ceiling");
  });

  it("applies the ceiling as strictest-wins", () => {
    expect(applyTargetPolicyCeiling("FULL_AUTO", { aiMaxAutomationMode: "auto" })).toEqual({ mode: "AUTO", capped: true });
    expect(applyTargetPolicyCeiling("ASSISTED", { aiMaxAutomationMode: "auto" })).toEqual({ mode: "ASSISTED", capped: false });
    expect(applyTargetPolicyCeiling("AUTO", { aiMaxAutomationMode: "plan" })).toEqual({ mode: "PLAN_ONLY", capped: true });
  });

  it("refuses auto-execution when a target's ceiling is below AUTO", () => {
    expect(decide({ policies: { ...platform, aiMaxAutomationMode: "confirm" } })).toEqual({ autoRun: false, reason: "target_policy_ceiling" });
  });

  it("downgrades FULL_AUTO to AUTO rules under an `auto` target ceiling", () => {
    const policies = { ...platform, aiMaxAutomationMode: "auto" as const };
    expect(decide({ policies, effectiveRisk: "high" })).toEqual({ autoRun: false, reason: "risk_requires_confirm_in_auto" });
    expect(decide({ policies, effectiveRisk: "low" })).toEqual({ autoRun: true, decisionSource: "AI_MODE_AUTO" });
  });

  it("honours aiFullAutoAllowCritical === false from any target (ANDed into the scoped snapshot)", () => {
    expect(decide({ effectiveRisk: "critical", policies: { ...platform, aiFullAutoAllowCritical: true } }))
      .toEqual({ autoRun: true, decisionSource: "AI_MODE_FULL_AUTO" });
    expect(decide({ effectiveRisk: "critical", policies: { ...platform, aiFullAutoAllowCritical: false } }))
      .toEqual({ autoRun: false, reason: "critical_requires_confirm" });
  });

  it("never auto-runs a change that needs an explicit acknowledgement (protected config)", () => {
    expect(decide({ actionType: "modify_config", requiresExplicitAck: true, policies: { ...platform, aiFullAutoAllowCritical: true }, effectiveRisk: "critical" }))
      .toEqual({ autoRun: false, reason: "explicit_ack_required" });
  });
});

describe("multi-target auto-execution rules", () => {
  const ids = ["s1", "s2", "s3"];

  it("requires every target to be pinned (all or nothing)", () => {
    expect(decide({ targetServerIds: ids, rollout: { canaryFirst: true, stopOnFailure: true }, pinnedServerIds: ["s1", "s2"] }))
      .toEqual({ autoRun: false, reason: "target_outside_pinned_servers" });
    expect(decide({ targetServerIds: ids, rollout: { canaryFirst: true, stopOnFailure: true }, pinnedServerIds: ids }))
      .toEqual({ autoRun: true, decisionSource: "AI_MODE_FULL_AUTO" });
  });

  it("caps AUTO at five targets and requires canary + stop-on-failure", () => {
    const six = ["a", "b", "c", "d", "e", "f"];
    expect(MAX_AUTO_MULTI_TARGETS).toBe(5);
    expect(decide({ effectiveMode: "AUTO", targetServerIds: six, rollout: { canaryFirst: true, stopOnFailure: true } }))
      .toEqual({ autoRun: false, reason: "auto_multi_target_cap" });
    expect(decide({ effectiveMode: "AUTO", targetServerIds: ids, rollout: { canaryFirst: false, stopOnFailure: true } }))
      .toEqual({ autoRun: false, reason: "auto_multi_target_requires_canary" });
    expect(decide({ effectiveMode: "AUTO", targetServerIds: ids, rollout: { canaryFirst: true, stopOnFailure: false } }))
      .toEqual({ autoRun: false, reason: "auto_multi_target_requires_canary" });
    expect(decide({ effectiveMode: "AUTO", targetServerIds: ids.slice(0, 5), rollout: { canaryFirst: true, stopOnFailure: true } }))
      .toEqual({ autoRun: true, decisionSource: "AI_MODE_AUTO" });
  });

  it("requires a canary in FULL_AUTO (stop-on-failure optional)", () => {
    const many = Array.from({ length: 20 }, (_, index) => `s${index}`);
    expect(decide({ targetServerIds: many, rollout: { canaryFirst: false, stopOnFailure: true } }))
      .toEqual({ autoRun: false, reason: "full_auto_multi_target_requires_canary" });
    expect(decide({ targetServerIds: many, rollout: { canaryFirst: true, stopOnFailure: false } }))
      .toEqual({ autoRun: true, decisionSource: "AI_MODE_FULL_AUTO" });
  });

  it("keeps single-target behaviour unchanged", () => {
    expect(decide({ effectiveMode: "AUTO" })).toEqual({ autoRun: true, decisionSource: "AI_MODE_AUTO" });
    expect(decide({ effectiveMode: "AUTO", targetServerIds: ["s1"] })).toEqual({ autoRun: true, decisionSource: "AI_MODE_AUTO" });
    expect(decide({ pinnedServerIds: ["s2"] })).toEqual({ autoRun: false, reason: "target_outside_pinned_servers" });
  });
});
