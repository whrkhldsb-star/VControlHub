import { beforeEach, describe, expect, it, vi } from "vitest";
import { emptyDisclosureDependencies, encodeAssistantDisclosure } from "@/lib/ai/hosted-disclosure";
import { getConversationById } from "@/lib/ai/service-crud";
import type { SessionPayload } from "@/lib/auth/session";

const db = vi.hoisted(() => ({
  aiConversation: { findFirst: vi.fn() },
  aiHostedAction: { findMany: vi.fn() },
  server: { findMany: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ prisma: db }));

const now = new Date("2026-12-22T00:00:00Z");
const session: SessionPayload = {
  userId: "u1", username: "u1", roles: [], mustChangePassword: false, currentTeamId: "team-1",
  permissions: ["ai:chat", "server:read", "server:ssh", "command:create"],
};
const noSources = encodeAssistantDisclosure(emptyDisclosureDependencies());
const row = (id: string, role: string, fields: Record<string, unknown> = {}) => ({
  id, role, content: "", reasoningContent: null, toolCalls: "[]", toolCallId: null, disclosure: role === "assistant" ? noSources : null,
  createdAt: now, hostedActions: [], ...fields,
});
const call = (id: string, name: string) => JSON.stringify([{ id, type: "function", function: { name, arguments: JSON.stringify({ serverQuery: "nowhere", command: "uptime" }) } }]);
const reply = (id: string, callId: string, error: Record<string, unknown>) => row(id, "tool", { toolCallId: callId, content: JSON.stringify({ success: false, data: null, ...error }) });

async function load(messages: ReturnType<typeof row>[]) {
  db.aiConversation.findFirst.mockResolvedValue({ id: "conv-1", createdAt: now, updatedAt: now, messages: [...messages].reverse() });
  db.aiHostedAction.findMany.mockResolvedValue([]);
  db.server.findMany.mockResolvedValue([{ id: "srv-1", teamId: "team-1" }]);
  return (await getConversationById("conv-1", session)).messages;
}

describe("a tool call that failed before it had a card", () => {
  beforeEach(() => vi.resetAllMocks());

  it("tells the page the action and the reason of each safe error, while the replayed content stays redacted", async () => {
    const messages = await load([
      row("m-user", "user", { content: "check the server" }),
      row("m-a1", "assistant", { toolCalls: call("call-1", "execute_command") }),
      reply("m-t1", "call-1", { error: "未指定服务器", nonDisclosing: true }),
      row("m-a2", "assistant", { toolCalls: JSON.stringify([
        { id: "call-2", type: "function", function: { name: "servers", arguments: '{"action":"status","input":{"serverQuery":"nowhere"}}' } },
      ]) }),
      reply("m-t2", "call-2", { error: "未指定服务器", nonDisclosing: true }),
      row("m-a3", "assistant", { content: "The server could not be found." }),
    ]);
    const tools = messages.filter((message) => message.role === "tool");
    expect(tools.map((message) => message.content)).toEqual([JSON.stringify({ redacted: true, data: null }), JSON.stringify({ redacted: true, data: null })]);
    expect(tools.map((message) => message.toolFailure)).toEqual([
      { actionType: "execute_command", reason: "未指定服务器" },
      { actionType: "get_status", reason: "未指定服务器" },
    ]);
    expect(messages.at(-1)!.content).toBe("The server could not be found.");
  });

  it("keeps the card of a later call in the same turn after an error that disclosed nothing", async () => {
    const card = {
      id: "act-approve", teamId: "team-1", serverId: "srv-1", targetServerIds: ["srv-1"], requesterId: "u1", toolCallId: "call-2",
      actionType: "execute_command", params: JSON.stringify({ command: "systemctl restart nginx", serverId: "srv-1" }),
      result: null, status: "PENDING_APPROVAL", createdAt: now,
    };
    const messages = await load([
      row("m-user", "user", { content: "restart nginx" }),
      row("m-a1", "assistant", { content: "trying", toolCalls: JSON.stringify([{ id: "call-1", type: "function", function: { name: "bad_tool", arguments: "{}" } }]) }),
      reply("m-t1", "call-1", { error: "Unknown tool", nonDisclosing: true }),
      row("m-a2", "assistant", {
        content: "Please approve restarting nginx.",
        toolCalls: JSON.stringify([{ id: "call-2", type: "function", function: { name: "execute_command", arguments: card.params } }]),
        hostedActions: [card],
      }),
    ]);
    expect(messages[1]!.content).toBe("trying");
    expect(messages[3]).toMatchObject({
      content: "Please approve restarting nginx.",
      hostedActions: [{ id: card.id, params: card.params, targetServerIds: ["srv-1"] }],
    });
  });

  it("tells nothing of an error that names a server the viewer cannot read", async () => {
    const messages = await load([
      row("m-user", "user", { content: "check the server" }),
      row("m-a1", "assistant", { toolCalls: call("call-1", "execute_command") }),
      reply("m-t1", "call-1", { error: "srv-2 is a Windows node", disclosedServers: [{ id: "srv-2", teamId: "team-2" }] }),
      row("m-a2", "assistant", { content: "srv-2 runs Windows." }),
    ]);
    expect(messages[2]).toMatchObject({ content: JSON.stringify({ redacted: true, data: null }) });
    expect(messages[2]!.toolFailure).toBeUndefined();
    expect(messages[3]).toMatchObject({ withheld: true, content: "" });
  });
});
