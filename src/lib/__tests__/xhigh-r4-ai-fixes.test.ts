import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import type { Permission } from "@/lib/auth/rbac";
import { getConversationById } from "@/lib/ai/service-crud";
import { getPendingActions } from "@/lib/ai/hosted-service";
import { getHostedActionLiveStatus } from "@/lib/ai/hosted-outcome";
import { executeServerlessQuery } from "@/lib/ai/hosted-safe-queries";
import { buildAiChatMessagePayload } from "@/lib/ai/chat-message-payload";
import { emptyDisclosureDependencies, encodeAssistantDisclosure, type DisclosureDependencies } from "@/lib/ai/hosted-disclosure";
import { GET as conversationGet } from "@/app/api/ai/conversations/[id]/route";
import { GET as pendingGet } from "@/app/api/ai/hosted-actions/route";
import { GET as statusGet } from "@/app/api/ai/hosted-actions/[id]/route";

// Keep the real route, bearer intersection, history builder and card projections. Only the data sources are replaced.
const db = vi.hoisted(() => ({
  aiHostedAction: { findMany: vi.fn(), findFirst: vi.fn() }, aiConversation: { findFirst: vi.fn() },
  knowledgeBase: { count: vi.fn(), findMany: vi.fn() },
  server: { findMany: vi.fn() }, trafficSnapshot: { groupBy: vi.fn(), findFirst: vi.fn() },
}));
const auth = vi.hoisted(() => ({ verify: vi.fn(), owner: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("@/lib/api-token/service", () => ({ verifyApiToken: auth.verify }));
vi.mock("@/lib/api-token/authorization", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/api-token/authorization")>(), loadApiTokenOwnerSession: auth.owner,
}));

const now = new Date("2026-11-30T00:00:00Z");
const session: SessionPayload = { userId: "u", username: "u", roles: [], mustChangePassword: false, currentTeamId: "team",
  permissions: ["ai:chat", "server:read", "server:ssh", "command:create", "playbook:run", "health:read"] };
function card(actionType: string, params = {}, result: unknown = null) {
  return { id: "a", teamId: "team", serverId: null as string | null, targetServerIds: [] as string[], requesterId: "u", toolCallId: "call",
    actionType, params: JSON.stringify(params), result: JSON.stringify(result), createdAt: now, status: "COMPLETED" };
}
type Card = ReturnType<typeof card>;
function msg(role: string, id: string, content: string, hostedActions: Card[] = []) {
  return { id, role, content, reasoningContent: null as string | null, toolCalls: "[]", toolCallId: role === "tool" ? "call" : null,
    imageUrls: "[]", createdAt: now, hostedActions };
}
function assistant(id: string, content: string, sources: Partial<DisclosureDependencies> = {}, hostedActions: Card[] = []) {
  return { ...msg("assistant", id, content, hostedActions), imageUrls: encodeAssistantDisclosure({ ...emptyDisclosureDependencies(), ...sources }) };
}
function history(messages: ReturnType<typeof msg>[]) {
  db.aiConversation.findFirst.mockImplementation(async () => ({ id: "c", teamId: session.currentTeamId, createdAt: now, updatedAt: now, messages: [...messages].reverse() }));
}
function calls(args: string, name = "list_servers") {
  return JSON.stringify([{ id: "call", type: "function", function: { name, arguments: args } }]);
}
function install(action: Card) {
  db.aiHostedAction.findFirst.mockResolvedValue(action);
  db.aiHostedAction.findMany.mockResolvedValue([action]);
  history([msg("user", "u", "question"), { ...msg("assistant", "m", "", [action]), toolCalls: calls("{}") }, msg("tool", "a", action.result)]);
}
beforeEach(() => {
  vi.resetAllMocks();
  db.server.findMany.mockResolvedValue([{ id: "visible", teamId: "team" }]);
});

describe("hosted action disclosure", () => {
  it.each(["server:ssh", "command:create"] as Permission[])("withholds even a visible target's pending config after losing %s", async revoked => {
    const action = { ...card("modify_config", { configPreview: { diff: "private-diff" }, content: "private-file",
      serverSnapshot: { id: "visible", name: "private-name", host: "private-host" } }), serverId: "visible", targetServerIds: ["visible"] };
    install(action);
    const [authorized] = await getPendingActions(session);
    expect(authorized?.params).toContain("private-diff");
    const [redacted] = await getPendingActions({ ...session, permissions: session.permissions!.filter(p => p !== revoked) });
    expect(redacted).toMatchObject({ params: "{}", serverId: null, server: null, targetServerIds: [] });
    expect(JSON.stringify(redacted)).not.toContain("private-");
  });

  it.each(["create_automation_task", "run_playbook"])("filters revoked identities from each %s projection", async type => {
    const params = type === "create_automation_task" ? { servers: [{ id: "visible", name: "ok" }, { id: "hidden", host: "hidden-host" }] }
      : { targetServerIds: ["visible", "hidden"] };
    const action = card(type, params);
    // Exercise params-only targets (no duplicated FK/column) and targets present only in the column.
    action.targetServerIds = ["visible", "column-target"];
    install(action);
    const [pending, polled, conv] = await Promise.all([getPendingActions(session), getHostedActionLiveStatus("a", session), getConversationById("c", session)]);
    expect(pending[0]).toMatchObject({ params: "{}", targetServerIds: [] });
    for (const projected of [polled!.action, conv.messages[1]!.hostedActions[0]!]) {
      expect(projected.targetServerIds).toEqual(["visible"]);
      expect(JSON.parse(projected.params)).toEqual(type === "run_playbook" ? { targetServerIds: ["visible"] } : { servers: [{ id: "visible", name: "ok" }] });
    }
    for (const query of db.server.findMany.mock.calls) expect(query[0].where.id.in).toEqual(expect.arrayContaining(["visible", "hidden", "column-target"]));
    expect(conv.messages.at(-1)!.content).toContain('"redacted":true');
  });

  it("binds a weighted traffic average to every sampled server, not just the latest", async () => {
    db.trafficSnapshot.groupBy.mockResolvedValue([
      { serverId: "visible", _sum: { rxRateBps: 21, txRateBps: 27 }, _count: { _all: 3 } },
      { serverId: "hidden", _sum: { rxRateBps: 7, txRateBps: 5 }, _count: { _all: 1 } },
    ]);
    db.trafficSnapshot.findFirst.mockResolvedValue({ serverId: "visible", iface: "private-iface", sampledAt: now });
    const result = await executeServerlessQuery({ actionType: "query_traffic", params: {} }, session);
    expect(result?.data).toMatchObject({ sampleCount: 4, averageRxBps: 7, averageTxBps: 8, contributingServerIds: ["visible", "hidden"] });
    install(card("query_traffic", {}, result!.data));
    const polled = await getHostedActionLiveStatus("a", session);
    const conv = await getConversationById("c", session);
    for (const projection of [polled, conv]) {
      expect(JSON.stringify(projection)).not.toMatch(/private-iface|sampleCount|averageRxBps|hidden/);
      expect(JSON.stringify(projection)).toContain("redacted");
    }
    db.server.findMany.mockResolvedValue([{ id: "visible", teamId: "team" }, { id: "hidden", teamId: "team" }]);
    expect((await getHostedActionLiveStatus("a", session))!.action.result).toContain("private-iface");
    expect((await getConversationById("c", session)).messages.at(-1)!.content).toContain("private-iface");
  });

  it.each(["latest", "latestSample"])("withholds a legacy traffic average with only %s provenance", async key => {
    install(card("query_traffic", {}, { [key]: { serverId: "visible" }, averageRxBps: 111 }));
    for (const view of [await getConversationById("c", session), await getHostedActionLiveStatus("a", session)]) {
      expect(JSON.stringify(view)).not.toContain("averageRxBps");
      expect(JSON.stringify(view)).toContain("redacted");
    }
  });
});

describe("derived replies and replay", () => {
  const knowledgeBaseId = "kb-team";
  beforeEach(() => {
    db.aiHostedAction.findMany.mockResolvedValue([]);
    db.knowledgeBase.count.mockResolvedValue(1);
    db.knowledgeBase.findMany.mockImplementation(async ({ where }: { where: { id: { in: string[] }; teamId: string } }) =>
      where.teamId === session.currentTeamId && where.id.in.includes(knowledgeBaseId) ? [{ id: knowledgeBaseId }] : []);
  });

  it("withholds every dependent assistant and its generated cards/replies; a later reply only by its recorded sources", async () => {
    const a = card("list_servers", {}, { servers: [{ id: "hidden", host: "SECRET" }] });
    const b = { ...card("search_knowledge", { query: "SECRET-copy" }, { hits: [{ knowledgeBaseId, excerpt: "SECRET-copy" }] }), id: "b" };
    const turn = [msg("user", "u", "lookup"), { ...assistant("m1", "plan", {}, [a]), toolCalls: calls(a.params) }, msg("tool", a.id, a.result),
      { ...assistant("m2", "SECRET-answer", { actions: [a.id] }, [b]), toolCalls: calls(b.params, b.actionType), reasoningContent: "SECRET-thought" }, msg("tool", b.id, b.result),
      assistant("m3", "SECRET-after-second-tool", { actions: [a.id, b.id], knowledgeBases: [knowledgeBaseId] }), msg("user", "u2", "unrelated")];
    // A legacy reply (no recorded sources) after a withheld turn cannot prove it does not quote it (W4 P1-7).
    history([...turn, msg("assistant", "m4", "legacy answer")]);
    expect((await getConversationById("c", session)).messages.at(-1)!.content).toBe("");
    // A reply that recorded its sources (none of them withheld) stays visible in the next turn.
    history([...turn, assistant("m4", "independent answer")]);
    const conv = await getConversationById("c", session);
    const payload = buildAiChatMessagePayload({ conv, body: { content: "next" }, isVisionCapable: false, locale: "en" });
    for (const view of [conv.messages, payload.historyMessages]) {
      expect(JSON.stringify(view)).not.toContain("SECRET");
      expect(JSON.stringify(view)).toContain("independent answer");
    }
    expect(conv.messages[3]).toMatchObject({ reasoningContent: null, toolCalls: "[]", hostedActions: [] });
    db.server.findMany.mockResolvedValue([{ id: "hidden", teamId: "team" }]);
    const authorized = await getConversationById("c", session);
    expect(authorized.messages[3]!.reasoningContent).toBe("SECRET-thought");
    expect(authorized.messages[3]!.hostedActions).toMatchObject([{ id: b.id, params: b.params }]);
    expect(authorized.messages[5]!.content).toBe("SECRET-after-second-tool");
    const replay = buildAiChatMessagePayload({ conv: authorized, body: { content: "next" }, isVisionCapable: false, locale: "en" });
    expect(replay.historyMessages).toContainEqual({ role: "tool", tool_call_id: b.toolCallId, content: b.result });
  });

  it("fails closed for the leading assistant on a full history page cut after a tool result", async () => {
    history([msg("assistant", "orphan", "SECRET"), msg("user", "u", "next"),
      ...Array.from({ length: 498 }, (_, i) => assistant(`m${i}`, "independent"))]);
    const conv = await getConversationById("c", session, { id: "cursor", createdAt: now });
    expect(conv.messages[0]).toMatchObject({ content: "", withheldReason: "history_window" });
    expect(conv.messages[2]!.content).toBe("independent");
  });
});

describe("bearer GET projections", () => {
  it.each(["conversation", "status", "pending"])("%s honors only scopes held by both token and live owner", async endpoint => {
    const action = card("list_servers", { serverId: "visible", serverSnapshot: { id: "visible", name: "fixture-server", host: "authorized-host" } },
      { servers: [{ id: "visible", host: "authorized-host" }] });
    action.serverId = "visible";
    install(action);
    const path = endpoint === "conversation" ? "/api/ai/conversations/c" : endpoint === "status" ? "/api/ai/hosted-actions/a" : "/api/ai/hosted-actions";
    const get = endpoint === "conversation" ? conversationGet : endpoint === "status" ? statusGet : pendingGet;
    for (const [tokenRead, ownerRead] of [[true, true], [false, true], [true, false]]) {
      auth.verify.mockResolvedValue({ userId: "u", teamId: "team", tokenId: "token", scopes: tokenRead ? ["ai:chat", "server:read"] : ["ai:chat"] });
      auth.owner.mockResolvedValue({ ...session, permissions: ownerRead ? session.permissions : ["ai:chat"] });
      const response = await get(new Request("http://test" + path, { headers: { authorization: "Bearer test-fixture" } }), { params: Promise.resolve({ id: endpoint === "conversation" ? "c" : "a" }) });
      expect(response.status).toBe(200);
      expect((await response.text()).includes("authorized-host")).toBe(Boolean(tokenRead && ownerRead));
    }
  });
});
