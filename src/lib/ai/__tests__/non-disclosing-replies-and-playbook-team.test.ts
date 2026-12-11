import { readFileSync, rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyDisclosureDependencies, encodeAssistantDisclosure } from "@/lib/ai/hosted-disclosure";
import { getConversationById } from "@/lib/ai/service-crud";
import type { SessionPayload } from "@/lib/auth/session";

const db = vi.hoisted(() => ({
  aiConversation: { findFirst: vi.fn() },
  aiHostedAction: { findMany: vi.fn() },
  server: { findMany: vi.fn() },
}));

vi.mock("@/lib/db", () => ({ prisma: db }));
const roots: string[] = [];

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Round 5 Opus Convergence Gate fixes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("P2-3: non-disclosing answerWithError tool replies do not hide subsequent approval cards in the same turn", async () => {
    const now = new Date("2026-12-01T00:00:00Z");
    const session: SessionPayload = {
      userId: "u1",
      username: "u1",
      roles: [],
      mustChangePassword: false,
      currentTeamId: "team-1",
      permissions: ["ai:chat", "server:read", "server:ssh", "command:create"],
    };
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
    // Neither assistant used protected input: the only intervening result is the non-disclosing error.
    const noSources = encodeAssistantDisclosure(emptyDisclosureDependencies());
    const messages = [
      { id: "m-user", role: "user", content: "restart nginx", reasoningContent: null, toolCalls: "[]", toolCallId: null, imageUrls: "[]", createdAt: now, hostedActions: [] },
      { id: "m-asst-1", role: "assistant", content: "trying", reasoningContent: null, toolCalls: JSON.stringify([{ id: "call-1", type: "function", function: { name: "bad_tool", arguments: "{}" } }]), toolCallId: null, imageUrls: noSources, createdAt: now, hostedActions: [] },
      { id: "m-tool-err", role: "tool", content: JSON.stringify({ success: false, data: null, error: "Unknown tool", nonDisclosing: true }), reasoningContent: null, toolCalls: "[]", toolCallId: "call-1", imageUrls: "[]", createdAt: now, hostedActions: [] },
      { id: "m-asst-2", role: "assistant", content: "Please approve restarting nginx.", reasoningContent: null, toolCalls: JSON.stringify([{ id: "call-2", type: "function", function: { name: "execute_command", arguments: approvalCard.params } }]), toolCallId: null, imageUrls: noSources, createdAt: now, hostedActions: [approvalCard] },
    ];
    db.aiConversation.findFirst.mockResolvedValue({ id: "conv-1", createdAt: now, updatedAt: now, messages: [...messages].reverse() });
    db.aiHostedAction.findMany.mockResolvedValue([]);
    db.server.findMany.mockResolvedValue([{ id: "srv-1", teamId: "team-1" }]);

    const conv = await getConversationById("conv-1", session);
    expect(conv.messages[1]!.content).toBe("trying");
    expect(conv.messages[3]!.content).toBe("Please approve restarting nginx.");
    expect(conv.messages[3]!.hostedActions).toMatchObject([{ id: approvalCard.id, params: approvalCard.params, targetServerIds: ["srv-1"] }]);
  });

  it("P2-4: hosted-service stamps playbook.teamId and chat-orchestrator allows all-customers admin run_playbook disclosure", () => {
    const hostedService = readFileSync("src/lib/ai/hosted-service.ts", "utf8");
    expect(hostedService).toContain("teamId: playbook.teamId ?? null");
    expect(hostedService).toMatch(/playbookProposal\s*\?\s*playbookProposal\.teamId/);

    const orchestrator = readFileSync("src/lib/ai/chat-orchestrator.ts", "utf8");
    expect(orchestrator).toContain("allowsAnyLiveTeamForAction(session, actionType, teamId)");
    expect(orchestrator).toContain('JSON.stringify([anyTeam ? "__any__" : teamId, connect])');
  });
});
