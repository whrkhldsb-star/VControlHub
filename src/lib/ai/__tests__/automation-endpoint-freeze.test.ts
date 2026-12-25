// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

describe("R10 behavioral integration checks", () => {
  it("A-P2-3: materializeAutomationProposal rejects a card whose target host changed or lacks frozen fingerprints", async () => {
    vi.resetModules();
    const serverFindMany = vi.fn();
    const createCommandRequest = vi.fn();
    vi.doMock("@/lib/db", () => ({
      prisma: {
        commandTemplate: { findFirst: vi.fn() },
        server: { findMany: serverFindMany },
        setting: { findMany: vi.fn().mockResolvedValue([]) },
        approvalPolicyOverride: { findMany: vi.fn().mockResolvedValue([]) },
      },
    }));
    vi.doMock("@/lib/command/service", () => ({ createCommandRequest }));
    vi.doMock("@/lib/scheduled-task/service", () => ({ createScheduledTask: vi.fn() }));
    const { materializeAutomationProposal, executeAutomationProposal } = await import("@/lib/ai/automation-service");

    const actor = {
      userId: "u1",
      roles: ["admin" as const],
      currentTeamId: "team_1",
    };
    const baseServer = {
      id: "srv_1",
      name: "web-1",
      host: "10.0.0.1",
      port: 22,
      username: "root",
      connectionType: "SSH_KEY",
      sshKeyId: "key_1",
      managementMode: "DIRECT",
      agentTokenHash: null,
      operatingSystem: "LINUX",
      teamId: "team_1",
      hostKeySha256: "sha256:abc",
      policyTags: [],
    };
    serverFindMany.mockResolvedValue([baseServer]);
    const card = await materializeAutomationProposal(
      {
        name: "Check uptime",
        plan: "Run uptime",
        reason: "Verify host health",
        executionMode: "now",
        targetScope: "selected",
        serverIds: ["srv_1"],
        command: "uptime",
        approvalMode: "every_run",
      },
      actor,
    );
    expect(card.targetEndpointFingerprints).toHaveLength(1);

    // Legacy card with no frozen fingerprints is refused
    const legacyCard = { ...card } as Record<string, unknown>;
    delete legacyCard.targetEndpointFingerprints;
    await expect(executeAutomationProposal(legacyCard, actor, "h_legacy", card.teamId)).rejects.toThrow();

    // Repointed server host between proposal and confirmation is refused
    serverFindMany.mockResolvedValue([{ ...baseServer, host: "10.0.0.99" }]);
    await expect(executeAutomationProposal(card, actor, "h_repointed", card.teamId)).rejects.toThrow();
    expect(createCommandRequest).not.toHaveBeenCalled();

    // Unchanged server passes and registers assertFrozenHostedEndpoints + recordEndpointReceipts
    serverFindMany.mockResolvedValue([baseServer]);
    createCommandRequest.mockResolvedValue({ id: "req_1", requiresApproval: true });
    await executeAutomationProposal(card, actor, "h_ok", card.teamId);
    expect(createCommandRequest).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: "ai-automation:h_ok" }),
      expect.anything(),
      undefined,
      expect.any(Function),
      { origin: "AI_AUTOMATION", recordEndpointReceipts: true },
    );
    // Inside the request transaction the frozen endpoints are read again, locked: a host repointed after
    // confirmation began still refuses the command.
    const recheck = createCommandRequest.mock.calls[0]![3] as (tx: unknown, commandRequestId: string) => Promise<void>;
    const link = vi.fn(async () => ({ count: 1 }));
    const locked = (row: typeof baseServer) => ({ $queryRaw: vi.fn(async () => [row]), aiHostedAction: { updateMany: link } });
    await expect(recheck(locked(baseServer), "cmd_1")).resolves.toBeUndefined();
    // The card is linked in the same transaction: the command's outcome can come back before the card records it.
    expect(link).toHaveBeenCalledWith({ where: { id: "h_ok", commandRequestId: null }, data: { commandRequestId: "cmd_1" } });
    await expect(recheck(locked({ ...baseServer, host: "10.0.0.99" }), "cmd_2")).rejects.toThrow();
  });
});
