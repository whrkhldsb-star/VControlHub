import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Permission } from "@/lib/auth/rbac";
import type { HostedActionSession } from "../hosted-helpers";

const { serverFindMany, settingFindMany, overrideFindMany } = vi.hoisted(() => ({
  serverFindMany: vi.fn(),
  settingFindMany: vi.fn(),
  overrideFindMany: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    commandTemplate: { findFirst: vi.fn() },
    server: { findMany: serverFindMany },
    setting: { findMany: settingFindMany },
    approvalPolicyOverride: { findMany: overrideFindMany },
  },
}));
vi.mock("@/lib/command/service", () => ({ createCommandRequest: vi.fn() }));
vi.mock("@/lib/scheduled-task/service", () => ({ createScheduledTask: vi.fn() }));

const { materializeAutomationProposal, executeAutomationProposal } = await import("../automation-service");

const actor: HostedActionSession = {
  userId: "u1", roles: [], currentTeamId: "team_1",
  permissions: ["server:ssh", "command:create", "command:approve", "command:execute", "team:manage"] as Permission[],
};
const plan = {
  name: "Check status", plan: "Read uptime", reason: "Status check", executionMode: "daily", dailyTime: "03:30",
  targetScope: "all", command: "hostname", approvalMode: "every_run",
};

describe("AI automations on Windows Agent targets (R20 Item 2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settingFindMany.mockResolvedValue([]);
    overrideFindMany.mockResolvedValue([]);
  });

  it("accepts homogeneous Agent-managed Windows targets and stamps expectedOperatingSystem WINDOWS", async () => {
    serverFindMany.mockResolvedValue([
      { id: "w1", name: "A", host: "10.0.0.1", teamId: "team_1", operatingSystem: "WINDOWS", managementMode: "AGENT", policyTags: [] },
      { id: "w2", name: "B", host: "10.0.0.2", teamId: "team_1", operatingSystem: "WINDOWS", managementMode: "AGENT", policyTags: [] },
    ]);
    const card = await materializeAutomationProposal(plan, actor);
    expect(card.operatingSystem).toBe("WINDOWS");
    const { createScheduledTask } = await import("@/lib/scheduled-task/service");
    vi.mocked(createScheduledTask).mockResolvedValue({ id: "task_1", scheduleType: "CRON", nextRunAt: null, approvalRequired: true } as Awaited<ReturnType<typeof createScheduledTask>>);
    await executeAutomationProposal(card, actor, "hosted_1", card.teamId);
    expect(createScheduledTask).toHaveBeenCalledWith(expect.objectContaining({ expectedOperatingSystem: "WINDOWS", serverIds: ["w1", "w2"] }), expect.anything(), "ai-automation:hosted_1");
  });

  it("stamps expectedOperatingSystem LINUX for Linux tasks", async () => {
    serverFindMany.mockResolvedValue([{ id: "l1", name: "A", host: "10.0.0.1", teamId: "team_1", operatingSystem: "LINUX", managementMode: "DIRECT", policyTags: [] }]);
    const card = await materializeAutomationProposal(plan, actor);
    const { createScheduledTask } = await import("@/lib/scheduled-task/service");
    vi.mocked(createScheduledTask).mockResolvedValue({ id: "task_1", scheduleType: "CRON", nextRunAt: null, approvalRequired: true } as Awaited<ReturnType<typeof createScheduledTask>>);
    await executeAutomationProposal(card, actor, "hosted_2", card.teamId);
    expect(createScheduledTask).toHaveBeenCalledWith(expect.objectContaining({ expectedOperatingSystem: "LINUX" }), expect.anything(), "ai-automation:hosted_2");
  });

  it("refuses Windows targets that are not Agent-managed", async () => {
    serverFindMany.mockResolvedValue([{ id: "w1", name: "A", host: "10.0.0.1", teamId: "team_1", operatingSystem: "WINDOWS", managementMode: "DIRECT", policyTags: [] }]);
    await expect(materializeAutomationProposal(plan, actor)).rejects.toThrow(/Agent/);
  });

  it("refuses a mix of Linux and Windows targets", async () => {
    serverFindMany.mockResolvedValue([
      { id: "l1", name: "A", host: "10.0.0.1", teamId: "team_1", operatingSystem: "LINUX", managementMode: "DIRECT", policyTags: [] },
      { id: "w1", name: "B", host: "10.0.0.2", teamId: "team_1", operatingSystem: "WINDOWS", managementMode: "AGENT", policyTags: [] },
    ]);
    await expect(materializeAutomationProposal(plan, actor)).rejects.toThrow(/Windows/);
  });

  it("refuses a confirmed card whose targets changed operating system", async () => {
    serverFindMany.mockResolvedValue([{ id: "w1", name: "A", host: "10.0.0.1", teamId: "team_1", operatingSystem: "WINDOWS", managementMode: "AGENT", policyTags: [] }]);
    const card = await materializeAutomationProposal(plan, actor);
    await expect(executeAutomationProposal({ ...card, operatingSystem: "LINUX" }, actor, "hosted_3", card.teamId)).rejects.toThrow();
  });

  it("checks unattended approve_once runs against the targets' layered policy", async () => {
    serverFindMany.mockResolvedValue([{ id: "l1", name: "A", host: "10.0.0.1", teamId: "team_1", operatingSystem: "LINUX", managementMode: "DIRECT", policyTags: ["pci"] }]);
    await expect(materializeAutomationProposal({ ...plan, approvalMode: "approve_once" }, actor)).resolves.toMatchObject({ approvalRequired: false });
    overrideFindMany.mockResolvedValue([
      { id: "rule", version: 1, teamId: null, serverTag: "pci", commandApprovalPolicy: null, aiCommandApprovalPolicy: "always", deployApprovalPolicy: null, aiMaxAutomationMode: null, aiFullAutoAllowCritical: null, description: null },
    ]);
    await expect(materializeAutomationProposal({ ...plan, approvalMode: "approve_once" }, actor)).rejects.toThrow();
  });
});
