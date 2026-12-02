import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Permission, RoleKey } from "@/lib/auth/rbac";

const prismaMock = vi.hoisted(() => ({
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
  aiConversation: { findFirst: vi.fn() },
  server: { findMany: vi.fn() },
  aiHostedAction: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
  },
  commandRequest: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
  },
  commandTarget: {
    findMany: vi.fn(),
  },
  aiMessage: {
    upsert: vi.fn(),
    updateMany: vi.fn(),
  },
  setting: {
    findMany: vi.fn(),
  },
}));

vi.mock("@/lib/db", () => ({ prisma: prismaMock }));

import {
  ACTIVE_GENERATION,
  isActiveGenerationMarker,
  makeGenerationLease,
  parseGenerationStartedAt,
} from "../chat-generation";
import {
  getHostedActionLiveStatus,
  projectCommandOutcomeToHostedAction,
} from "../hosted-outcome";
import { toolExecutionStepUpdate } from "@/app/ai/hooks/use-ai-chat-stream";
import {
  getApprovalPolicySettings,
  invalidateApprovalPolicyCache,
} from "@/lib/command/approval-policy-settings";

describe("R19 Phase 4 review hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation(async (fn: (tx: typeof prismaMock) => unknown) => fn(prismaMock));
  });

  it("issues unique timestamped generation leases so delayed continuations never age out early (Astra P1-3)", () => {
    const now = 1_795_000_000_000;
    const leaseA = makeGenerationLease(now);
    const leaseB = makeGenerationLease(now);
    expect(leaseA).not.toBe(leaseB);
    expect(isActiveGenerationMarker(leaseA)).toBe(true);
    expect(isActiveGenerationMarker(ACTIVE_GENERATION)).toBe(true);
    expect(parseGenerationStartedAt(leaseA, new Date(0))).toBe(now);
    expect(parseGenerationStartedAt(ACTIVE_GENERATION, new Date(12345))).toBe(12345);
  });

  it("skips loading CommandTarget stdout/stderr when no unsettled AiHostedAction links to the command (Astra P2-8)", async () => {
    prismaMock.commandRequest.findUnique.mockResolvedValueOnce({
      id: "cmd_plain",
      status: "COMPLETED",
    });
    prismaMock.aiHostedAction.findFirst.mockResolvedValueOnce(null);

    const projected = await projectCommandOutcomeToHostedAction("cmd_plain");
    expect(projected).toBe(false);
    expect(prismaMock.commandTarget.findMany).not.toHaveBeenCalled();
  });

  it("redacts stored action.result and suppresses command details in live polling without server:read (Astra P1-6)", async () => {
    prismaMock.aiHostedAction.findFirst.mockResolvedValueOnce({
      id: "act_live_1",
      conversationId: "conv_1",
      teamId: "team_a",
      requesterId: "user_1",
      actionType: "execute_command",
      actionName: "Execute command",
      status: "COMPLETED",
      riskLevel: "high",
      effectiveRisk: "high",
      riskReasons: ["high.service_mutation"],
      decisionSource: "REQUESTER_CONFIRMED",
      modeAtDecision: "ASSISTED",
      commandRequestId: "cmd_1",
      result: JSON.stringify({
        commandRequestId: "cmd_1",
        status: "COMPLETED",
        stdout: "SECRET_OUTPUT_SHOULD_NOT_LEAK",
        stderr: "ERR_SECRET",
        targets: [{ id: "t1", stdout: "LEAK" }],
      }),
      errorMessage: "ERR_SECRET",
      createdAt: new Date("2026-11-28T00:00:00Z"),
      approvedAt: null,
      executedAt: null,
      completedAt: new Date("2026-11-28T00:01:00Z"),
      server: { id: "srv_1", name: "prod-1", host: "10.0.0.1" },
    });

    prismaMock.commandRequest.findFirst.mockResolvedValueOnce({
      id: "cmd_1",
      status: "COMPLETED",
      command: "systemctl restart nginx",
      origin: "AI_CHAT",
      riskLevel: "high",
      decisionSource: "REQUESTER_CONFIRMED",
      targets: [],
    });

    const live = await getHostedActionLiveStatus("act_live_1", {
      userId: "user_1",
      roles: [] as RoleKey[],
      permissions: ["ai:chat" as Permission], // no server:read
      currentTeamId: "team_a",
    });

    expect(live).not.toBeNull();
    if (!live) throw new Error("expected live status");
    expect(live.command?.targets).toEqual([]);
    expect(live.command?.command).toBe("");
    expect(live.action.errorMessage).toBeNull();
    expect(live.action.server).toBeNull();
    // Without server:read, target selection is forced to an empty set so no server names or stdout/stderr are ever loaded.
    expect(prismaMock.commandRequest.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          targets: expect.objectContaining({
            where: { id: { in: [] } },
          }),
        }),
      }),
    );
    expect(live.action.result).toBeTruthy();
    expect(live.action.result).not.toContain("SECRET_OUTPUT_SHOULD_NOT_LEAK");
    expect(live.action.result).not.toContain("ERR_SECRET");
    const parsed = JSON.parse(live.action.result!);
    expect(parsed).toMatchObject({ commandRequestId: "cmd_1", status: "COMPLETED" });
    expect(parsed.stdout).toBeNull();
    expect(parsed.stderr).toBeNull();
    expect(parsed.targets).toBeUndefined();
  });

  it.each([false, true])("scopes paired tool content when its card is outside the page (visible=%s)", async (visible) => {
    const { getConversationById } = await import("../service-crud");
    const action = { id: "a", teamId: "t", serverId: "s", params: "{}", actionType: "read_file", toolCallId: "call" };
    prismaMock.aiConversation.findFirst.mockResolvedValueOnce({ messages: [
      { id: "a", role: "tool", toolCallId: "call", content: "resource output", hostedActions: [] },
    ] });
    prismaMock.aiHostedAction.findMany.mockResolvedValueOnce([action]);
    prismaMock.server.findMany.mockResolvedValueOnce([{ id: "s", teamId: visible ? "t" : "new-team" }]);
    const result = await getConversationById("c", { userId: "u", currentTeamId: "t", roles: ["admin"] });
    expect(prismaMock.aiHostedAction.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { conversationId: "c", id: { in: ["a"] } } }));
    expect(result.messages[0]).toMatchObject({ toolCallId: "call", content: visible ? "resource output" : JSON.stringify({ redacted: true, data: null }) });
  });

  it("withholds serverless backup output and copied errors after a permission change", async () => {
    const { getConversationById } = await import("../service-crud");
    const action = { id: "a", teamId: "t", serverId: null, params: "{}", actionType: "list_backups", toolCallId: "call",
      errorMessage: "fixture-backup-detail", result: JSON.stringify({ backups: [{ note: "fixture-backup-detail" }] }) };
    prismaMock.aiConversation.findFirst.mockResolvedValueOnce({ messages: [
      { id: "a", role: "tool", toolCallId: "call", content: action.result, hostedActions: [] },
      { id: "m", role: "assistant", content: "", hostedActions: [action] },
    ] });
    const session = { userId: "u", currentTeamId: "t", roles: [], permissions: ["ai:chat"] as Permission[] };
    expect(JSON.stringify(await getConversationById("c", session))).not.toContain("fixture-backup-detail");
    prismaMock.aiHostedAction.findFirst.mockResolvedValueOnce(action);
    expect(JSON.stringify(await getHostedActionLiveStatus("a", session))).not.toContain("fixture-backup-detail");
  });

  it("does not treat a deleted server's stored config preview as serverless", async () => {
    const action = { id: "a", teamId: "t", serverId: null, actionType: "modify_config", status: "COMPLETED",
      params: JSON.stringify({ serverSnapshot: { id: "gone", host: "fixture-host" }, configPreview: { diff: "fixture-config" } }),
      result: JSON.stringify({ stdout: "fixture-output" }) };
    prismaMock.aiHostedAction.findFirst.mockResolvedValueOnce(action);
    prismaMock.server.findMany.mockResolvedValueOnce([]);
    const live = await getHostedActionLiveStatus("a", { userId: "u", currentTeamId: "t", roles: ["admin"] });
    expect(live).not.toBeNull();
    expect(JSON.stringify(live)).not.toContain("fixture-");
  });

  it("maps tool_execution awaiting_review frames to awaiting state instead of running (Astra P2-1)", () => {
    const update = toolExecutionStepUpdate({
      toolCallId: "tc_review",
      actionId: "act_review",
      commandRequestId: "cmd_review",
      phase: "awaiting_review",
      effectiveRisk: "high",
      decisionSource: "AI_MODE_AUTO",
    });
    expect(update).toEqual({
      toolCallId: "tc_review",
      auto: true,
      phase: "awaiting_review",
      state: "awaiting",
      actionId: "act_review",
      commandRequestId: "cmd_review",
      riskLevel: "high",
      decisionSource: "AI_MODE_AUTO",
    });
  });

  it("drops stale in-flight approval-policy cache writes after invalidation (Carbon P2-4)", async () => {
    invalidateApprovalPolicyCache();
    let resolveStale!: (rows: Array<{ key: string; value: string }>) => void;
    const stalePromise = new Promise<Array<{ key: string; value: string }>>((resolve) => {
      resolveStale = resolve;
    });
    prismaMock.setting.findMany
      .mockReturnValueOnce(stalePromise)
      .mockResolvedValueOnce([{ key: "command.approvalPolicy", value: "always" }]);

    const first = getApprovalPolicySettings();
    // Policy updated & cache invalidated while the first DB read is still in flight.
    invalidateApprovalPolicyCache();
    resolveStale([{ key: "command.approvalPolicy", value: "never" }]);
    await first;

    // Next read MUST NOT see the stale "never" value; it must re-read "always".
    const fresh = await getApprovalPolicySettings();
    expect(fresh.commandApprovalPolicy).toBe("always");
    expect(prismaMock.setting.findMany).toHaveBeenCalledTimes(2);
    invalidateApprovalPolicyCache();
  });
});
