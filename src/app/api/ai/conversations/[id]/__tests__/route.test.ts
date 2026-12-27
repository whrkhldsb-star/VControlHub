import { beforeEach, describe, expect, it, vi } from "vitest";
import { auditUserAction } from "@/lib/auth/audit-log";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    requireApiPermission: vi.fn(),
    requireApiSession: vi.fn(),
    getConversationById: vi.fn(),
    updateConversation: vi.fn(),
    deleteConversation: vi.fn(),
    clearConversationMessages: vi.fn(),
    serializeConversation: vi.fn(),
  },
}));

vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: vi.fn() }));
vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: mocks.requireApiPermission,
}));
vi.mock("@/lib/auth/api-session", () => ({
  requireApiSession: mocks.requireApiSession,

  isSessionPayload: (value: unknown) => Boolean(value),
}));
vi.mock("@/lib/ai/service", () => ({
  getConversationById: mocks.getConversationById,
  updateConversation: mocks.updateConversation,
  deleteConversation: mocks.deleteConversation,
  clearConversationMessages: mocks.clearConversationMessages,
  serializeConversation: mocks.serializeConversation,
  MESSAGE_TAKE: 500,
}));

const route = await import("../route");

const session = { userId: "user-a", username: "alice", currentTeamId: "team-a" };

const fakeConv = {
  id: "c1", messages: [], title: "Plan", createdAt: new Date("2026-01-01T00:00:00Z"), updatedAt: new Date("2026-01-01T00:00:00Z"),
};

describe("/api/ai/conversations/[id] - ownership enforcement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiPermission.mockResolvedValue({ session });
    mocks.requireApiSession.mockResolvedValue(session);
    mocks.getConversationById.mockResolvedValue(fakeConv);
    mocks.updateConversation.mockResolvedValue(fakeConv);
    mocks.deleteConversation.mockResolvedValue(undefined);
    mocks.clearConversationMessages.mockResolvedValue(undefined);
    mocks.serializeConversation.mockImplementation((c) => c);
  });

  it("GET calls getConversationById with the authenticated customer session", async () => {
    const req = new Request("http://local/api/ai/conversations/c1", { method: "GET" });
    const res = await route.GET(req, { params: Promise.resolve({ id: "c1" }) });
    expect(res.status).toBe(200);
    expect(mocks.getConversationById).toHaveBeenCalledWith("c1", session);
  });

  it("PATCH calls updateConversation with the authenticated customer session", async () => {
    const req = new Request("http://local/api/ai/conversations/c1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "New title" }),
    });
    const res = await route.PATCH(req, { params: Promise.resolve({ id: "c1" }) });
    expect(res.status).toBe(200);
    expect(mocks.updateConversation).toHaveBeenCalledWith("c1", session, expect.objectContaining({ title: "New title" }));
  });

  it("PATCH clearMessages calls clearConversationMessages with the authenticated customer session", async () => {
    const req = new Request("http://local/api/ai/conversations/c1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clearMessages: true }),
    });
    const res = await route.PATCH(req, { params: Promise.resolve({ id: "c1" }) });
    expect(res.status).toBe(200);
    expect(auditUserAction).toHaveBeenCalledWith("user-a", "conversation.clear", { conversationId: "c1" }, undefined, "team-a");
    expect(mocks.clearConversationMessages).toHaveBeenCalledWith("c1", session);
  });

  it("DELETE calls deleteConversation with the authenticated customer session", async () => {
    const req = new Request("http://local/api/ai/conversations/c1", { method: "DELETE" });
    const res = await route.DELETE(req, { params: Promise.resolve({ id: "c1" }) });
    expect(res.status).toBe(200);
    expect(mocks.deleteConversation).toHaveBeenCalledWith("c1", session);
  });
});