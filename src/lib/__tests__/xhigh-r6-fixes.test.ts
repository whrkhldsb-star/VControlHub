/**
 * Round 6 Opus (`effort: max`) Convergence Gate regression tests:
 * - P2: Unbound tool error replies must never exempt server-disclosing errors
 *   (like `serverQueryAmbiguous` or `windowsRequiresAgent`) from current server
 *   visibility checks in `getConversationById` or `buildAiChatMessagePayload`.
 * - Non-blocking hardening:
 *   - Windows wildcard Azure CLI (`accessTokens.json`, `msal_token_cache.json`)
 *     and gcloud (`application_default_credentials.json`) probes.
 *   - Consistent `allowsAnyLiveTeamForAction` across history, pending, and live
 *     status projections for legacy team-less playbooks owned by all-customers admins.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { buildAiChatMessagePayload } from "@/lib/ai/chat-message-payload";
import {
  allowsAnyLiveTeamForAction,
  HostedServerDisclosureError,
  resolveHostedCommandTargets,
  resolveServerId,
} from "@/lib/ai/hosted-helpers";
import { getHostedActionLiveStatus } from "@/lib/ai/hosted-outcome";
import { getPendingActions } from "@/lib/ai/hosted-service";
import { getConversationById } from "@/lib/ai/service-crud";
import type { SessionPayload } from "@/lib/auth/session";
import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import { commandMentionsSensitivePath } from "@/lib/command/sensitive-paths";
import { BusinessError } from "@/lib/errors";

const db = vi.hoisted(() => ({
  aiConversation: { findFirst: vi.fn() },
  aiHostedAction: { findMany: vi.fn(), findFirst: vi.fn() },
  server: { findMany: vi.fn(), findFirst: vi.fn() },
}));

vi.mock("@/lib/db", () => ({ prisma: db }));

const now = new Date("2026-12-01T00:00:00Z");

const baseSession: SessionPayload = {
  userId: "u1",
  username: "u1",
  roles: [],
  mustChangePassword: false,
  currentTeamId: "team-1",
  permissions: ["ai:chat", "server:read", "server:ssh", "command:create"],
};

describe("Round 6 Opus max convergence fixes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("resolveServerId and resolveHostedCommandTargets attach server provenance on disclosing errors", async () => {
    db.server.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "srv-1", name: "web-1", host: "10.0.0.11", teamId: "team-1" },
        { id: "srv-2", name: "web-2", host: "10.0.0.12", teamId: "team-1" },
      ]);
    await expect(resolveServerId({ serverQuery: "web" }, baseSession)).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(BusinessError);
      expect(err).toBeInstanceOf(HostedServerDisclosureError);
      expect((err as HostedServerDisclosureError).disclosedServers).toEqual([
        { id: "srv-1", teamId: "team-1" },
        { id: "srv-2", teamId: "team-1" },
      ]);
      return true;
    });

    db.server.findMany.mockResolvedValueOnce([
      { id: "win-1", name: "win-direct", host: "10.0.0.21", teamId: "team-1", operatingSystem: "WINDOWS", managementMode: "DIRECT", policyTags: [] },
    ]);
    await expect(resolveHostedCommandTargets(["win-1"], baseSession)).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(HostedServerDisclosureError);
      expect((err as HostedServerDisclosureError).disclosedServers).toEqual([
        { id: "win-1", teamId: "team-1" },
      ]);
      return true;
    });
  });

  it("withholds follow-up assistant text after serverQueryAmbiguous when viewer lacks server:read or loses access to any named server", async () => {
    const ambiguousError = '"web" fits several servers: web-1 (10.0.0.11, id srv-1); web-2 (10.0.0.12, id srv-2). Ask the user which one is meant.';
    const followUp = "Which server did you mean: web-1 (10.0.0.11) or web-2 (10.0.0.12)?";
    const approvalCard = {
      id: "act-approve",
      teamId: "team-1",
      serverId: "srv-1",
      targetServerIds: ["srv-1"],
      requesterId: "u1",
      toolCallId: "call-2",
      actionType: "execute_command",
      params: JSON.stringify({ command: "systemctl restart nginx", serverId: "srv-1" }),
      result: null,
      status: "PENDING_APPROVAL",
      createdAt: now,
    };
    const buildConv = (toolContent: string) => ({
      id: "conv-1",
      createdAt: now,
      updatedAt: now,
      messages: [
        { id: "m-user", role: "user", content: "check nginx on web", reasoningContent: null, toolCalls: "[]", toolCallId: null, imageUrls: "[]", createdAt: now, hostedActions: [] },
        { id: "m-asst-1", role: "assistant", content: "checking", reasoningContent: null, toolCalls: JSON.stringify([{ id: "call-1", type: "function", function: { name: "check_service_status", arguments: '{"serverQuery":"web"}' } }]), toolCallId: null, imageUrls: "[]", createdAt: now, hostedActions: [] },
        { id: "m-tool-err", role: "tool", content: toolContent, reasoningContent: null, toolCalls: "[]", toolCallId: "call-1", imageUrls: "[]", createdAt: now, hostedActions: [] },
        { id: "m-asst-2", role: "assistant", content: followUp, reasoningContent: null, toolCalls: JSON.stringify([{ id: "call-2", type: "function", function: { name: "execute_command", arguments: "{}" } }]), toolCallId: null, imageUrls: "[]", createdAt: now, hostedActions: [approvalCard] },
      ].reverse(),
    });
    const disclosedEnvelope = JSON.stringify({
      success: false,
      data: null,
      error: ambiguousError,
      disclosedServers: [
        { id: "srv-1", teamId: "team-1" },
        { id: "srv-2", teamId: "team-1" },
      ],
    });

    // 1. Viewer with ai:chat only (no server:read): follow-up IP and replay are blanked.
    db.aiConversation.findFirst.mockResolvedValueOnce(buildConv(disclosedEnvelope));
    db.aiHostedAction.findMany.mockResolvedValueOnce([]);
    const noServerRead = await getConversationById("conv-1", { ...baseSession, permissions: ["ai:chat"] });
    const replayNoRead = buildAiChatMessagePayload({ conv: noServerRead, body: { content: "next" }, isVisionCapable: false, locale: "en" });
    expect(noServerRead.messages[3]!.content).toBe("");
    expect(JSON.stringify(noServerRead)).not.toContain("10.0.0.12");
    expect(JSON.stringify(replayNoRead.historyMessages)).not.toContain("10.0.0.12");

    // 2. Owner after web-2 moved to another customer (team-2): follow-up IP is blanked.
    db.aiConversation.findFirst.mockResolvedValueOnce(buildConv(disclosedEnvelope));
    db.aiHostedAction.findMany.mockResolvedValueOnce([]);
    db.server.findMany.mockResolvedValueOnce([
      { id: "srv-1", teamId: "team-1" },
      { id: "srv-2", teamId: "team-2" },
    ]);
    const moved = await getConversationById("conv-1", baseSession);
    expect(moved.messages[3]!.content).toBe("");
    expect(JSON.stringify(moved)).not.toContain("10.0.0.12");

    // 3. Owner after read access to web-2 was revoked: follow-up IP is blanked.
    db.aiConversation.findFirst.mockResolvedValueOnce(buildConv(disclosedEnvelope));
    db.aiHostedAction.findMany.mockResolvedValueOnce([]);
    db.server.findMany.mockResolvedValueOnce([{ id: "srv-1", teamId: "team-1" }]);
    const revoked = await getConversationById("conv-1", baseSession);
    expect(revoked.messages[3]!.content).toBe("");
    expect(JSON.stringify(revoked)).not.toContain("10.0.0.12");

    // 4. Owner who can still see both servers in their original team: follow-up and approval card stay visible.
    db.aiConversation.findFirst.mockResolvedValueOnce(buildConv(disclosedEnvelope));
    db.aiHostedAction.findMany.mockResolvedValueOnce([]);
    db.server.findMany.mockResolvedValueOnce([
      { id: "srv-1", teamId: "team-1" },
      { id: "srv-2", teamId: "team-1" },
    ]);
    const allowed = await getConversationById("conv-1", baseSession);
    expect(allowed.messages[3]!.content).toBe(followUp);
    expect(allowed.messages[3]!.hostedActions).toHaveLength(1);
    expect(allowed.messages[3]!.hostedActions[0]!.id).toBe("act-approve");

    // 5. Legacy/unmarked unbound error (no nonDisclosing, no disclosedServers) fails closed.
    const unmarkedEnvelope = JSON.stringify({ success: false, data: null, error: ambiguousError });
    db.aiConversation.findFirst.mockResolvedValueOnce(buildConv(unmarkedEnvelope));
    db.aiHostedAction.findMany.mockResolvedValueOnce([]);
    db.server.findMany.mockResolvedValueOnce([
      { id: "srv-1", teamId: "team-1" },
      { id: "srv-2", teamId: "team-1" },
    ]);
    const legacy = await getConversationById("conv-1", baseSession);
    expect(legacy.messages[3]!.content).toBe("");
    expect(JSON.stringify(legacy)).not.toContain("10.0.0.12");
  });

  it("nonDisclosing error never clears an already-withheld turn", async () => {
    const hiddenAction = {
      id: "act-hidden",
      teamId: "team-1",
      serverId: "srv-hidden",
      targetServerIds: ["srv-hidden"],
      toolCallId: "call-1",
      actionType: "list_servers",
      params: "{}",
      result: JSON.stringify({ servers: [{ id: "srv-hidden", host: "10.9.9.9" }] }),
      status: "COMPLETED",
      createdAt: now,
    };
    const messages = [
      { id: "m-user", role: "user", content: "list", reasoningContent: null, toolCalls: "[]", toolCallId: null, imageUrls: "[]", createdAt: now, hostedActions: [] },
      { id: "m-asst-1", role: "assistant", content: "ok", reasoningContent: null, toolCalls: JSON.stringify([{ id: "call-1", type: "function", function: { name: "list_servers", arguments: "{}" } }]), toolCallId: null, imageUrls: "[]", createdAt: now, hostedActions: [hiddenAction] },
      { id: "act-hidden", role: "tool", content: hiddenAction.result, reasoningContent: null, toolCalls: "[]", toolCallId: "call-1", imageUrls: "[]", createdAt: now, hostedActions: [] },
      { id: "m-tool-err", role: "tool", content: JSON.stringify({ success: false, data: null, error: "Unknown tool", nonDisclosing: true }), reasoningContent: null, toolCalls: "[]", toolCallId: "call-2", imageUrls: "[]", createdAt: now, hostedActions: [] },
      { id: "m-asst-2", role: "assistant", content: "leaked 10.9.9.9", reasoningContent: null, toolCalls: "[]", toolCallId: null, imageUrls: "[]", createdAt: now, hostedActions: [] },
    ];
    db.aiConversation.findFirst.mockResolvedValueOnce({ id: "conv-1", createdAt: now, updatedAt: now, messages: [...messages].reverse() });
    db.aiHostedAction.findMany.mockResolvedValueOnce([]);
    db.server.findMany.mockResolvedValueOnce([]);

    const conv = await getConversationById("conv-1", baseSession);
    expect(conv.messages[4]!.content).toBe("");
    expect(JSON.stringify(conv)).not.toContain("10.9.9.9");
  });

  it("classifies Windows wildcard Azure CLI and gcloud token reads as high without false positives", () => {
    for (const cmd of [
      String.raw`Get-Content C:\Users\Administrator\*\accessTokens.json`,
      String.raw`Get-Content C:\Users\Administrator\*\msal_token_cache.json`,
      String.raw`Get-Content C:\Users\Administrator\AppData\Roaming\*\application_default_credentials.json`,
    ]) {
      expect(commandMentionsSensitivePath(cmd, "WINDOWS"), cmd).toBe(true);
      expect(classifyCommandRisk(cmd, "WINDOWS").level, cmd).toBe("high");
    }
    for (const benign of [
      String.raw`Get-ChildItem C:\Users\bob\Documents\*`,
      String.raw`Get-ChildItem C:\Users\bob\*`,
      String.raw`Get-Content C:\logs\report-*`,
    ]) {
      expect(classifyCommandRisk(benign, "WINDOWS").level, benign).toBe("low");
    }
  });

  it("allows all-customers admins to view legacy team-less run_playbook actions consistently across history, pending, and live status", async () => {
    const adminSession: SessionPayload = {
      userId: "admin-1",
      username: "admin",
      roles: ["admin"],
      mustChangePassword: false,
      currentTeamId: null,
      permissions: ["ai:chat", "server:read", "playbook:run"],
    };
    expect(allowsAnyLiveTeamForAction(adminSession, "run_playbook", null)).toBe(true);
    expect(allowsAnyLiveTeamForAction(baseSession, "run_playbook", null)).toBe(false);

    const legacyPlaybookAction = {
      id: "act-pb",
      conversationId: "conv-pb",
      messageId: "m-asst",
      requesterId: "admin-1",
      toolCallId: "call-pb",
      teamId: null,
      serverId: null,
      targetServerIds: ["srv-t1"],
      actionType: "run_playbook",
      actionName: "Run playbook",
      params: JSON.stringify({ playbookId: "pb-1", targetServerIds: ["srv-t1"] }),
      status: "PENDING_APPROVAL",
      riskLevel: "medium",
      effectiveRisk: "medium",
      riskReasons: "[]",
      decisionSource: "policy",
      modeAtDecision: "ASSISTED",
      commandRequestId: null,
      autoApproved: false,
      result: null,
      errorMessage: null,
      createdAt: now,
      approvedAt: null,
      executedAt: null,
      completedAt: null,
    };

    db.aiHostedAction.findMany.mockResolvedValueOnce([legacyPlaybookAction]);
    db.server.findMany.mockResolvedValueOnce([{ id: "srv-t1", teamId: "team-1" }]);
    const pending = await getPendingActions(adminSession);
    expect(pending[0]!.targetServerIds).toEqual(["srv-t1"]);
    expect(JSON.parse(pending[0]!.params)).toEqual({ playbookId: "pb-1", targetServerIds: ["srv-t1"] });

    db.aiHostedAction.findFirst.mockResolvedValueOnce(legacyPlaybookAction);
    db.server.findMany.mockResolvedValueOnce([{ id: "srv-t1" }]);
    const live = await getHostedActionLiveStatus("act-pb", adminSession);
    expect(live!.action.targetServerIds).toEqual(["srv-t1"]);
    expect(db.server.findMany.mock.calls.at(-1)![0].where).not.toHaveProperty("teamId");

    db.aiConversation.findFirst.mockResolvedValueOnce({
      id: "conv-pb",
      createdAt: now,
      updatedAt: now,
      messages: [
        { id: "m-asst", role: "assistant", content: "Ready to run", reasoningContent: null, toolCalls: "[]", toolCallId: null, imageUrls: "[]", createdAt: now, hostedActions: [legacyPlaybookAction] },
        { id: "m-user", role: "user", content: "run playbook", reasoningContent: null, toolCalls: "[]", toolCallId: null, imageUrls: "[]", createdAt: now, hostedActions: [] },
      ],
    });
    db.server.findMany.mockResolvedValueOnce([{ id: "srv-t1", teamId: "team-1" }]);
    const conv = await getConversationById("conv-pb", adminSession);
    expect(conv.messages[1]!.hostedActions[0]!.targetServerIds).toEqual(["srv-t1"]);
  });
});
