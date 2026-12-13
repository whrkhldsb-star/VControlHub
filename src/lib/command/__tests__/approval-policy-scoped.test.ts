import { describe, expect, it } from "vitest";
import { buildApprovalOverrideScopeKey, buildPolicyEvidenceV1, overrideRelaxes, resolveScopedApprovalPolicies, type ApprovalPolicyOverrideRule } from "../approval-policy";
import { DEFAULT_APPROVAL_POLICIES, type ApprovalPolicySnapshot } from "@/lib/settings/command-policy";
import { sanitizePolicyEvidenceForViewer } from "../policy-evidence";

const basePlatform: ApprovalPolicySnapshot = {
  ...DEFAULT_APPROVAL_POLICIES,
  commandApprovalPolicy: "high_risk",
  aiCommandApprovalPolicy: "inherit",
  deployApprovalPolicy: "always",
  commandSelfReview: "platform_admins",
  aiMaxAutomationMode: "full_auto",
  aiFullAutoAllowCritical: true,
};

describe("layered scoped approval policy engine (R20 Item 1)", () => {
  it("resolves L3 (customer+tag) > L2 (global tag) > L1 (customer) > L0 (platform)", () => {
    const rules: ApprovalPolicyOverrideRule[] = [
      {
        id: "r-customer",
        version: 1,
        teamId: "team-acme",
        serverTag: null,
        commandApprovalPolicy: "never",
        aiCommandApprovalPolicy: null,
        deployApprovalPolicy: null,
        aiMaxAutomationMode: "auto",
        aiFullAutoAllowCritical: null,
      },
      {
        id: "r-prod-global",
        version: 1,
        teamId: null,
        serverTag: "prod",
        commandApprovalPolicy: "always",
        aiCommandApprovalPolicy: null,
        deployApprovalPolicy: null,
        aiMaxAutomationMode: "confirm",
        aiFullAutoAllowCritical: false,
      },
      {
        id: "r-acme-prod",
        version: 2,
        teamId: "team-acme",
        serverTag: "prod",
        commandApprovalPolicy: "high_risk",
        aiCommandApprovalPolicy: null,
        deployApprovalPolicy: null,
        aiMaxAutomationMode: null,
        aiFullAutoAllowCritical: null,
      },
    ];

    // Prod server for Acme: L3 overrides command -> high_risk, L2 tightens ceiling -> confirm & allowCritical -> false
    const acmeProd = resolveScopedApprovalPolicies(basePlatform, rules, [
      { serverId: "srv-1", teamId: "team-acme", policyTags: ["prod"] },
    ]);
    expect(acmeProd.policies.commandApprovalPolicy).toBe("high_risk");
    // L0 aiCommandApprovalPolicy="inherit" resolves against target's resolved command policy ("high_risk")
    expect(acmeProd.policies.aiCommandApprovalPolicy).toBe("high_risk");
    expect(acmeProd.policies.aiMaxAutomationMode).toBe("confirm");
    expect(acmeProd.policies.aiFullAutoAllowCritical).toBe(false);
    expect(acmeProd.policies.commandSelfReview).toBe("platform_admins");

    // Prod server for Beta (no L3/L1): L2 global tag wins -> always
    const betaProd = resolveScopedApprovalPolicies(basePlatform, rules, [
      { serverId: "srv-2", teamId: "team-beta", policyTags: ["prod"] },
    ]);
    expect(betaProd.policies.commandApprovalPolicy).toBe("always");
    expect(betaProd.policies.aiCommandApprovalPolicy).toBe("always");
  });

  it("prevents a tag-only rule from relaxing deployApprovalPolicy indirectly through inherit", () => {
    const inheritPlatform: ApprovalPolicySnapshot = {
      ...basePlatform,
      commandApprovalPolicy: "always",
      deployApprovalPolicy: "inherit",
    };
    const tagRule: ApprovalPolicyOverrideRule = {
      id: "r-dev-tag",
      version: 1,
      teamId: null,
      serverTag: "dev",
      commandApprovalPolicy: "never",
      aiCommandApprovalPolicy: null,
      deployApprovalPolicy: null,
      aiMaxAutomationMode: null,
      aiFullAutoAllowCritical: null,
    };

    const resolved = resolveScopedApprovalPolicies(inheritPlatform, [tagRule], [
      { serverId: "srv-dev", teamId: "team-acme", policyTags: ["dev"] },
    ]);
    expect(resolved.policies.commandApprovalPolicy).toBe("never");
    expect(resolved.policies.deployApprovalPolicy).toBe("always");
  });

  it("merges mixed staging + prod targets using strictest-wins across all targets", () => {
    const rules: ApprovalPolicyOverrideRule[] = [
      {
        id: "r-staging",
        version: 1,
        teamId: null,
        serverTag: "staging",
        commandApprovalPolicy: "never",
        aiCommandApprovalPolicy: "never",
        deployApprovalPolicy: "never",
        aiMaxAutomationMode: "full_auto",
        aiFullAutoAllowCritical: null,
      },
      {
        id: "r-prod",
        version: 1,
        teamId: null,
        serverTag: "prod",
        commandApprovalPolicy: "always",
        aiCommandApprovalPolicy: "always",
        deployApprovalPolicy: "always",
        aiMaxAutomationMode: "plan",
        aiFullAutoAllowCritical: false,
      },
    ];

    const mixed = resolveScopedApprovalPolicies(basePlatform, rules, [
      { serverId: "srv-staging", teamId: "team-1", policyTags: ["staging"] },
      { serverId: "srv-prod", teamId: "team-1", policyTags: ["prod"] },
    ]);
    expect(mixed.policies.commandApprovalPolicy).toBe("always");
    expect(mixed.policies.aiCommandApprovalPolicy).toBe("always");
    expect(mixed.policies.deployApprovalPolicy).toBe("always");
    expect(mixed.policies.aiMaxAutomationMode).toBe("plan");
    expect(mixed.policies.aiFullAutoAllowCritical).toBe(false);
    expect(mixed.overridden).toBe(true);
  });

  it("never lets an override raise aiMaxAutomationMode above platform L0 and detects relaxing rules", () => {
    const platformConfirm: ApprovalPolicySnapshot = {
      ...basePlatform,
      commandApprovalPolicy: "always",
      aiMaxAutomationMode: "confirm",
    };
    const rule: ApprovalPolicyOverrideRule = {
      id: "r-relax",
      version: 1,
      teamId: "team-1",
      serverTag: "staging",
      commandApprovalPolicy: "never",
      aiCommandApprovalPolicy: null,
      deployApprovalPolicy: null,
      aiMaxAutomationMode: "full_auto",
      aiFullAutoAllowCritical: null,
    };
    const resolved = resolveScopedApprovalPolicies(platformConfirm, [rule], [
      { serverId: "srv-1", teamId: "team-1", policyTags: ["staging"] },
    ]);
    expect(resolved.policies.aiMaxAutomationMode).toBe("confirm");
    expect(resolved.policies.commandApprovalPolicy).toBe("never");
    expect(overrideRelaxes(rule, platformConfirm)).toEqual(["commandApprovalPolicy"]);
  });

  it("only allows tightening when platform L0 is degraded", () => {
    const rule: ApprovalPolicyOverrideRule = {
      id: "r-relax",
      version: 1,
      teamId: null,
      serverTag: "staging",
      commandApprovalPolicy: "never",
      aiCommandApprovalPolicy: null,
      deployApprovalPolicy: null,
      aiMaxAutomationMode: null,
      aiFullAutoAllowCritical: null,
    };
    const resolved = resolveScopedApprovalPolicies(
      { ...basePlatform, commandApprovalPolicy: "always" },
      [rule],
      [{ serverId: "srv-1", teamId: "team-1", policyTags: ["staging"] }],
      { degraded: true },
    );
    expect(resolved.degraded).toBe(true);
    expect(resolved.policies.commandApprovalPolicy).toBe("always");
  });

  it("builds unique tenant-scoped keys and redacts policyTags from non-admin evidence viewers", () => {
    expect(buildApprovalOverrideScopeKey("team-1", null)).toBe("team:team-1");
    expect(buildApprovalOverrideScopeKey(null, "Prod")).toBe("tag:prod");
    expect(buildApprovalOverrideScopeKey("team-1", "Prod")).toBe("team:team-1|tag:prod");
    expect(() => buildApprovalOverrideScopeKey(null, null)).toThrow();

    const resolution = resolveScopedApprovalPolicies(
      basePlatform,
      [
        {
          id: "r-1",
          version: 3,
          teamId: "team-1",
          serverTag: "pci-prod",
          commandApprovalPolicy: "always",
          aiCommandApprovalPolicy: null,
          deployApprovalPolicy: null,
          aiMaxAutomationMode: "confirm",
          aiFullAutoAllowCritical: false,
        },
      ],
      [
        { serverId: "srv-visible", teamId: "team-1", policyTags: ["pci-prod"] },
        { serverId: "srv-hidden", teamId: "team-1", policyTags: ["pci-prod"] },
      ],
    );
    const evidence = buildPolicyEvidenceV1(resolution, "USER_UI");
    const nonAdmin = sanitizePolicyEvidenceForViewer(evidence, {
      isGlobalAdmin: false,
      visibleServerIds: new Set(["srv-visible"]),
    });
    expect(nonAdmin?.rules[0]?.serverTag).toBeNull();
    expect(nonAdmin?.rules[0]?.scopeKey).toBe("policy_override");
    expect(nonAdmin?.perTarget?.map((t) => t.serverId)).toEqual(["srv-visible"]);

    const admin = sanitizePolicyEvidenceForViewer(evidence, { isGlobalAdmin: true });
    expect(admin?.rules[0]?.serverTag).toBe("pci-prod");
    expect(admin?.rules[0]?.scopeKey).toBe("team:team-1|tag:pci-prod");
  });

  it("never lets a tag-only (L2) override relax deployApprovalPolicy below platform L0", () => {
    const tagRule: ApprovalPolicyOverrideRule = {
      id: "r-tag-relax-deploy",
      version: 1,
      teamId: null,
      serverTag: "staging",
      commandApprovalPolicy: "never",
      aiCommandApprovalPolicy: null,
      deployApprovalPolicy: "never",
      aiMaxAutomationMode: null,
      aiFullAutoAllowCritical: null,
    };
    // Platform deployApprovalPolicy is "always"; L2 tag-only rule must stay clamped at "always".
    const resolved = resolveScopedApprovalPolicies(basePlatform, [tagRule], [
      { serverId: "srv-1", teamId: "team-1", policyTags: ["staging"] },
    ]);
    expect(resolved.policies.commandApprovalPolicy).toBe("never");
    expect(resolved.policies.deployApprovalPolicy).toBe("always");
  });
});
