import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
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
vi.mock("@/lib/auth/api-token-verification", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/auth/api-token-verification")>(), verifyApiToken: auth.verify,
}));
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
  db.server.findMany.mockResolvedValue([{ id: "visible", teamId: "team" }]);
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
