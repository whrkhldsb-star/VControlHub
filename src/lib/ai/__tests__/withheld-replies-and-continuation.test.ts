import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const model = () => ({
    findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), count: vi.fn(), deleteMany: vi.fn(),
    updateMany: vi.fn(), update: vi.fn(), create: vi.fn(), createMany: vi.fn(), upsert: vi.fn(),
  });
  return {
    $transaction: vi.fn(), $queryRaw: vi.fn(), $executeRaw: vi.fn(),
    aiConversation: model(), aiHostedAction: model(), aiMessage: model(), aiProvider: model(), server: model(),
    knowledgeBase: model(), knowledgeDocument: model(), knowledgeChunk: model(), setting: model(),
    approvalPolicyOverride: model(), team: model(),
  };
});
const transport = vi.hoisted(() => ({ run: vi.fn() }));

vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/command/direct-channel", () => ({ runDirectServerCommand: transport.run }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: vi.fn(), auditSystemAction: vi.fn() }));
import { continuationCandidate } from "@/app/ai/ai-hosted-action-utils";
import type { Message } from "@/app/ai/ai-types";
import type { SessionPayload } from "@/lib/auth/session";
import { isInterruptedMarkerMessage } from "@/lib/ai/chat-message-payload";
import { encodeAssistantDisclosure } from "@/lib/ai/hosted-disclosure";
import { getConversationById } from "@/lib/ai/service-crud";
import { en as aiEn, zh as aiZh } from "@/lib/i18n/dictionaries/ai";

type Row = Record<string, unknown>;
const now = new Date("2026-12-08T06:05:09Z");
const operator: SessionPayload = {
  userId: "u1", username: "operator", roles: [], mustChangePassword: false, currentTeamId: "team-1",
  permissions: ["ai:chat", "server:read", "server:ssh", "command:create", "command:read", "command:execute"],
};

beforeEach(() => {
  vi.resetAllMocks();
});

describe("S1-P1-7 withheld replies explain themselves, legacy replies are shown again, a deleted server does not taint later turns", () => {
  type Stored = Row & { id: string; role: string; content: string; hostedActions: Row[] };
  const stored = (id: string, role: string, content: string, extra: Row = {}): Stored =>
    ({ id, role, content, reasoningContent: null, toolCalls: "[]", toolCallId: null, imageUrls: "[]", createdAt: now, hostedActions: [], ...extra });
  const action = (id: string, overrides: Row = {}): Row => ({
    id, conversationId: "conv-1", messageId: "a1", toolCallId: "call-1", serverId: "srv-1", targetServerIds: [], teamId: "team-1",
    actionType: "execute_command", actionName: "Execute command", params: JSON.stringify({ serverId: "srv-1", command: "df -h" }),
    status: "COMPLETED", riskLevel: "medium", effectiveRisk: "medium", riskReasons: [], decisionSource: null, modeAtDecision: null,
    commandRequestId: null, autoApproved: false, result: JSON.stringify({ stdout: "SECRET-OUT" }), errorMessage: null, requesterId: "u1",
    createdAt: now, approvedAt: null, executedAt: null, completedAt: now, ...overrides,
  });
  const conversation = (messages: Stored[], extra: Row = {}) => db.aiConversation.findFirst.mockImplementation(async () => ({
    id: "conv-1", title: "t", systemPrompt: null, enableVision: false, hostingEnabled: true, automationMode: "ASSISTED", automationModeExpiresAt: null,
    pinnedServerIds: [], provider: { id: "prov-1", name: "p", type: "OPENAI" }, model: "gpt-test", createdAt: now, updatedAt: now, createdBy: "u1", teamId: "team-1",
    ...extra, messages: [...messages].reverse(),
  }));
  /** Servers the viewer may read and connect to; `existing` are rows that are there but out of reach. */
  const servers = (visible: string[], existing: string[] = []) => {
    db.server.findMany.mockImplementation(async (args: { where?: { id?: { in?: string[] } } }) =>
      (args?.where?.id?.in ?? []).filter((id) => visible.includes(id)).map((id) => ({ id, teamId: "team-1" })));
    db.server.findUnique.mockImplementation(async (args: { where: { id: string } }) =>
      [...visible, ...existing].includes(args.where.id) ? { id: args.where.id } : null);
  };
  const call = JSON.stringify([{ id: "call-1", type: "function", function: { name: "execute_command", arguments: "{}" } }]);
  const none = encodeAssistantDisclosure({ actions: [], servers: [], knowledgeBases: [] });
  const from = (...actions: string[]) => encodeAssistantDisclosure({ actions, servers: [], knowledgeBases: [] });
  /** A deleted server: the action's foreign key is nulled, its params still name the server. */
  const thread = (run: Row) => [
    stored("u1", "user", "check the disk"),
    stored("a1", "assistant", "", { toolCalls: call, hostedActions: [run], disclosure: none }),
    stored(String(run.id), "tool", JSON.stringify({ success: true, data: { stdout: "SECRET-OUT" } }), { toolCallId: "call-1" }),
    stored("a2", "assistant", "The disk is at SECRET-OUT.", { disclosure: from(String(run.id)) }),
    stored("u2", "user", "what is a cron expression?"),
    stored("a3", "assistant", "Five fields: minute, hour, day, month, weekday.", { disclosure: from(String(run.id)) }),
  ];
  const read = async () => {
    const conv = await getConversationById("conv-1", operator);
    return (id: string) => conv.messages.find((entry) => entry.id === id) as Row & { content: string };
  };

  beforeEach(() => {
    db.aiHostedAction.findMany.mockResolvedValue([]);
    db.aiMessage.findMany.mockResolvedValue([]);
    db.knowledgeBase.findMany.mockResolvedValue([]);
  });

  it("marks a reply it cannot show as withheld, with the reason, instead of an empty bubble", async () => {
    conversation(thread(action("act-1")));
    servers([], ["srv-1"]); // the server is there, the viewer may no longer reach it
    const message = await read();
    expect(message("a2")).toMatchObject({ content: "", withheld: true, withheldReason: "access_changed", reasoningContent: null });
    // A revoked grant still withholds what later turns were generated from.
    expect(message("a3")).toMatchObject({ content: "", withheld: true, withheldReason: "access_changed" });
    expect(message("u2")).not.toHaveProperty("withheld");
    expect(JSON.stringify(await getConversationById("conv-1", operator))).not.toContain("SECRET-OUT");
    for (const reason of ["server_deleted", "access_changed", "legacy_unverifiable", "history_window", "title"]) {
      expect(aiZh[`aiPage.withheld.${reason}`], reason).toBeTruthy();
      expect(aiEn[`aiPage.withheld.${reason}`], reason).toBeTruthy();
    }
  });

  it("withholds only the turn that worked on a deleted server: later turns are shown again", async () => {
    conversation(thread(action("act-1", { serverId: null })));
    servers([]); // no such row any more
    const message = await read();
    expect(message("a2")).toMatchObject({ content: "", withheld: true, withheldReason: "server_deleted" });
    expect(message("a3").content).toBe("Five fields: minute, hour, day, month, weekday.");
    expect(message("a3")).not.toHaveProperty("withheld");
    // What ran on the deleted server stays withheld.
    expect(JSON.stringify(await getConversationById("conv-1", operator))).not.toContain("SECRET-OUT");
  });

  it("shows everything while the server is there and reachable", async () => {
    conversation(thread(action("act-1")));
    servers(["srv-1"]);
    const message = await read();
    expect(message("a2").content).toBe("The disk is at SECRET-OUT.");
    expect(message("a3").content).toContain("Five fields");
  });

  it("never takes an unreadable server for a deleted one when the lookup fails", async () => {
    conversation(thread(action("act-1", { serverId: null })));
    servers([]);
    db.server.findUnique.mockRejectedValue(new Error("database unavailable"));
    const message = await read();
    expect(message("a3")).toMatchObject({ content: "", withheld: true, withheldReason: "access_changed" });
  });

  it("shows a pre-upgrade reply again while the owner can read the customer's knowledge bases", async () => {
    conversation([stored("u1", "user", "how do we back up?"), stored("old", "assistant", "Nightly, to the NAS.")]);
    servers([]);
    db.knowledgeBase.count.mockResolvedValue(2);
    const message = await read();
    expect(message("old").content).toBe("Nightly, to the NAS.");
    expect(message("old")).not.toHaveProperty("withheld");
    // Both counts are scoped to the conversation's customer and to live customers.
    expect(db.knowledgeBase.count).toHaveBeenCalledWith({ where: { teamId: "team-1", team: { deletedAt: null } } });
  });

  it("keeps it withheld, saying why, when some knowledge base of the customer is out of the viewer's reach", async () => {
    conversation([stored("u1", "user", "how do we back up?"), stored("old", "assistant", "Nightly, to the NAS.")]);
    servers([]);
    db.knowledgeBase.count.mockResolvedValueOnce(3).mockResolvedValueOnce(2);
    expect((await read())("old")).toMatchObject({ content: "", withheld: true, withheldReason: "legacy_unverifiable" });
  });

  it("still withholds a pre-upgrade reply that follows a result the viewer may not read", async () => {
    conversation([
      stored("u1", "user", "check the disk"),
      stored("a1", "assistant", "", { toolCalls: call, hostedActions: [action("act-1")], disclosure: none }),
      stored("act-1", "tool", JSON.stringify({ success: true, data: { stdout: "SECRET-OUT" } }), { toolCallId: "call-1" }),
      stored("u2", "user", "and?"),
      stored("old", "assistant", "As seen: SECRET-OUT."),
    ]);
    servers([], ["srv-1"]);
    db.knowledgeBase.count.mockResolvedValue(2);
    expect((await read())("old")).toMatchObject({ content: "", withheld: true, withheldReason: "access_changed" });
  });

  it("flags the marker of an aborted stream so the page continues from the turn before it", async () => {
    conversation([stored("u1", "user", "go"), stored("x", "assistant", "（生成已中止）", { disclosure: none })]);
    servers([]);
    expect((await read())("x")).toMatchObject({ interrupted: true, content: "（生成已中止）" });
  });
});

describe("S1-P2-1 / S1-P2-2 continuing after an aborted stream, and after confirmed steps", () => {
  it("recognizes the marker in both languages, and nothing else", () => {
    expect(isInterruptedMarkerMessage({ role: "assistant", content: "(generation interrupted)", toolCalls: "[]", hostedActions: [] })).toBe(true);
    expect(isInterruptedMarkerMessage({ role: "assistant", content: "（生成已中止）", toolCalls: null })).toBe(true);
    expect(isInterruptedMarkerMessage({ role: "assistant", content: "Partial answer\n\n(generation interrupted)", toolCalls: "[]" })).toBe(false);
    expect(isInterruptedMarkerMessage({ role: "user", content: "(generation interrupted)" })).toBe(false);
    expect(isInterruptedMarkerMessage({ role: "assistant", content: "(generation interrupted)", toolCalls: "[]", hostedActions: [{ id: "a" }] })).toBe(false);
    expect(isInterruptedMarkerMessage({ role: "assistant", content: "(generation interrupted)", toolCalls: '[{"id":"c"}]' })).toBe(false);
  });

  it("offers to continue the turn before the marker", () => {
    const base = { conversationId: "c", reasoningContent: null, imageUrls: "[]", model: null, inputTokens: null, outputTokens: null, latencyMs: null, createdAt: "" };
    const settled = { ...base, id: "a1", role: "assistant", content: "", hostedActions: [{ id: "act", status: "COMPLETED" }] } as unknown as Message;
    const marker = { ...base, id: "x", role: "assistant", content: "(generation interrupted)", interrupted: true } as Message;
    expect(continuationCandidate([settled, marker])).toEqual({ messageId: "a1", actionIds: ["act"], settled: true });
    // Without the flag (an ordinary answer after the turn) there is nothing to continue.
    expect(continuationCandidate([settled, { ...marker, interrupted: undefined }])).toBeNull();
  });

  it("asks before leaving a working conversation and resets auto-continue's budget on a confirmation", () => {
    // The wiring lives in the page shell: it is asserted where it is written.
    const client = readFileSync(path.resolve(process.cwd(), "src/app/ai/ai-client.tsx"), "utf8");
    expect(client).toMatch(/if \(action === "confirm"\) resetAutoBudgetRef\.current\(\);/);
    expect(client).toMatch(/resetAutoBudgetRef\.current = resetAutoBudget;/);
    expect(client).toMatch(/window\.addEventListener\("beforeunload", warn\)/);
    // An open conversation without a question is gone on with; every other one is left through the guard.
    expect(client).toMatch(/onNewConv=\{\(\) => \{\s*if \(unused\)[^\n]+\s*else leaveGuarded\(/);
    // A new conversation, another one from the list, and the one a provider just added starts.
    expect(client.match(/leaveGuarded\(\(\) => requestSettingsAction\(/g)).toHaveLength(3);
    for (const key of ["title", "streaming", "running", "stay", "confirm"]) {
      expect(aiZh[`aiPage.leave.${key}`], key).toBeTruthy();
      expect(aiEn[`aiPage.leave.${key}`], key).toBeTruthy();
    }
  });
});
