import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { routeSession } from "@/test/route-session-mock";
import { GET as conversationGet } from "@/app/api/ai/conversations/[id]/route";
import { GET as pendingGet } from "@/app/api/ai/hosted-actions/route";
import { GET as statusGet } from "@/app/api/ai/hosted-actions/[id]/route";

// Keep the real route, token verification, scope intersection, history builder and card projections.
const db = vi.hoisted(() => ({
  apiToken: { findUnique: vi.fn() },
  aiHostedAction: { findMany: vi.fn(), findFirst: vi.fn() }, aiConversation: { findFirst: vi.fn() },
  knowledgeBase: { count: vi.fn(), findMany: vi.fn() },
  server: { findMany: vi.fn() }, trafficSnapshot: { groupBy: vi.fn(), findFirst: vi.fn() },
}));
const auth = vi.hoisted(() => ({ owner: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("@/lib/auth/api-session", async () => (await import("@/test/route-session-mock")).apiSessionModule);
vi.mock("@/lib/auth/owner-session", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/auth/owner-session")>(), loadApiTokenOwnerSession: auth.owner,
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
  routeSession.current = session;
  db.server.findMany.mockResolvedValue([{ id: "visible", teamId: "team" }]);
});

describe("assistant GET projections", () => {
  it.each(["conversation", "status", "pending"])("%s keeps chat private to signed-in users and rechecks server access", async endpoint => {
    const action = card("list_servers", { serverId: "visible", serverSnapshot: { id: "visible", name: "fixture-server", host: "authorized-host" } },
      { servers: [{ id: "visible", host: "authorized-host" }] });
    action.serverId = "visible";
    install(action);
    const path = endpoint === "conversation" ? "/api/ai/conversations/c" : endpoint === "status" ? "/api/ai/hosted-actions/a" : "/api/ai/hosted-actions";
    const get = endpoint === "conversation" ? conversationGet : endpoint === "status" ? statusGet : pendingGet;
    const read = (headers?: HeadersInit) => get(new Request("http://test" + path, { headers }), {
      params: Promise.resolve({ id: endpoint === "conversation" ? "c" : "a" }),
    });
    auth.owner.mockResolvedValue(session);
    // A signed-in browser session cannot supply a missing token grant. A stale, unissued scope cannot either.
    for (const scopes of [["read", "server:read"], ["ai:chat", "server:read"]]) {
      db.apiToken.findUnique.mockResolvedValue({
        id: "token", createdBy: "u", teamId: "team", creator: { id: "u", status: "ACTIVE" },
        lastUsedAt: new Date(), approvalMode: "high_risk", scopes,
      });
      const denied = await read({ authorization: "Bearer test-fixture" });
      expect(denied.status).toBe(403);
      expect(await denied.text()).not.toContain("authorized-host");
    }
    expect(db.aiConversation.findFirst).not.toHaveBeenCalled();
    expect(db.aiHostedAction.findFirst).not.toHaveBeenCalled();
    expect(db.aiHostedAction.findMany).not.toHaveBeenCalled();
    for (const ownerRead of [true, false]) {
      routeSession.current = { ...session, permissions: ownerRead ? session.permissions : ["ai:chat"] };
      const response = await read();
      expect(response.status).toBe(200);
      expect((await response.text()).includes("authorized-host")).toBe(ownerRead);
    }
  });
});
