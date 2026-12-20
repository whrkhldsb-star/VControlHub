import { beforeEach, describe, expect, it, vi } from "vitest";

import { ForbiddenError, NotFoundError } from "@/lib/errors";
import { customerSession, platformSession, routeSession } from "@/test/route-session-mock";

vi.mock("@/lib/auth/api-session", async () => {
	const { NextResponse } = await import("next/server");
	const unauthenticated = () => NextResponse.json({ error: "unauthenticated" }, { status: 401 });
	return {
		getApiSession: vi.fn(async () => routeSession.current),
		requireApiSession: vi.fn(async () => routeSession.current ?? unauthenticated()),
		isSessionPayload: (value: unknown) => !(value instanceof Response),
	};
});
vi.mock("@/lib/http/rate-limit-presets", () => ({
	GENERAL_WRITE_LIMIT: { maxRequests: 1000, windowMs: 60_000 },
	GENERAL_READ_LIMIT: { maxRequests: 1000, windowMs: 60_000 },
	AGENT_POLL_LIMIT: { maxRequests: 1000, windowMs: 60_000 },
	withRateLimit: vi.fn(async () => ({ allowed: true, retryAfterMs: 0 })),
	rateLimitResponse: vi.fn(() => new Response("rate limited", { status: 429 })),
}));

const mocks = vi.hoisted(() => ({
	getConversationById: vi.fn(), updateConversation: vi.fn(), deleteConversation: vi.fn(), clearConversationMessages: vi.fn(),
	approveHostedAction: vi.fn(), confirmHostedAction: vi.fn(), rejectHostedAction: vi.fn(),
	fetchModelsFromCredentials: vi.fn(), getAiOpsLog: vi.fn(), approveRecommendation: vi.fn(), auditUserAction: vi.fn(),
	hostedFindUnique: vi.fn(),
}));
vi.mock("@/lib/ai/service", async (original) => {
	const actual = await original<typeof import("@/lib/ai/service")>();
	return { ...actual, getConversationById: mocks.getConversationById, updateConversation: mocks.updateConversation, deleteConversation: mocks.deleteConversation, clearConversationMessages: mocks.clearConversationMessages, serializeConversation: (c: unknown) => c, fetchModelsFromCredentials: mocks.fetchModelsFromCredentials };
});
vi.mock("@/lib/ai/hosted-service", () => ({ approveHostedAction: mocks.approveHostedAction, confirmHostedAction: mocks.confirmHostedAction, rejectHostedAction: mocks.rejectHostedAction }));
vi.mock("@/lib/ai/ops/service", () => ({ getAiOpsLog: mocks.getAiOpsLog, approveRecommendation: mocks.approveRecommendation }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.auditUserAction }));
vi.mock("@/lib/db", () => ({ prisma: { aiHostedAction: { findUnique: mocks.hostedFindUnique } } }));

const conversation = await import("../conversations/[id]/route");
const hosted = await import("../hosted-actions/[id]/route");
const opsLog = await import("../ops/logs/[id]/route");
const approve = await import("../ops/logs/[id]/approve/route");
const probe = await import("../models/probe/route");
const req = (method: string, url: string, body?: unknown) =>
	new Request(url, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const params = Promise.resolve({ id: "c_1" });

describe("AI conversation, hosted action and ops log routes", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		routeSession.current = customerSession(["ai:chat", "ai:ops:read", "ai:ops:manage"]);
		mocks.getConversationById.mockResolvedValue({ id: "c_1", title: "chat", messages: [] });
		mocks.updateConversation.mockResolvedValue({ id: "c_1", title: "renamed", createdAt: new Date("2026-10-11T00:00:00Z"), updatedAt: new Date("2026-10-11T00:00:00Z") });
		mocks.hostedFindUnique.mockResolvedValue({ id: "c_1", status: "APPROVED" });
		mocks.rejectHostedAction.mockResolvedValue({ id: "c_1", status: "REJECTED" });
		mocks.getAiOpsLog.mockResolvedValue({ id: "c_1" });
		mocks.approveRecommendation.mockResolvedValue({ ok: true });
	});

	it("conversation routes are per user: the owner id always comes from the session", async () => {
		expect(await (await conversation.GET(req("GET", "http://local/api/ai/conversations/c_1"), { params })).json()).toEqual({ conversation: { id: "c_1", title: "chat", messages: [] }, hasMore: false });
		expect(mocks.getConversationById).toHaveBeenCalledWith("c_1", routeSession.current);

		const renamed = await conversation.PATCH(req("PATCH", "http://local/api/ai/conversations/c_1", { title: "renamed" }), { params });
		expect(renamed.status).toBe(200);
		expect(mocks.updateConversation).toHaveBeenCalledWith("c_1", routeSession.current, expect.objectContaining({ title: "renamed" }));

		await conversation.PATCH(req("PATCH", "http://local/api/ai/conversations/c_1", { clearMessages: true }), { params });
		expect(mocks.clearConversationMessages).toHaveBeenCalledWith("c_1", routeSession.current);

		expect((await conversation.DELETE(req("DELETE", "http://local/api/ai/conversations/c_1"), { params })).status).toBe(200);
		expect(mocks.deleteConversation).toHaveBeenCalledWith("c_1", routeSession.current);

		mocks.getConversationById.mockRejectedValueOnce(new NotFoundError("missing"));
		expect((await conversation.GET(req("GET", "http://local/api/ai/conversations/c_1"), { params })).status).toBe(404);
		routeSession.current = customerSession([]);
		expect((await conversation.GET(req("GET", "http://local/api/ai/conversations/c_1"), { params })).status).toBe(403);
	});

	it.each(["AUTO", "FULL_AUTO"])("requires an explicit reviewed scope for %s even when enabling tools", async (automationMode) => {
		const url = "http://local/api/ai/conversations/c_1";
		const body = { automationMode, hostingEnabled: true };
		expect((await conversation.PATCH(req("PATCH", url, body), { params })).status).toBe(409);
		expect(mocks.updateConversation).not.toHaveBeenCalled();
		const grant = { ...body, expectedPinnedServerIds: [] };
		expect((await conversation.PATCH(req("PATCH", url, grant), { params })).status).toBe(200);
		expect(mocks.updateConversation).toHaveBeenCalledWith("c_1", routeSession.current, grant);
	});

	it("reports a failed execution after accepting confirmation", async () => {
		const failure = { id: "c_1", status: "FAILED", errorMessage: "task missing" };
		mocks.hostedFindUnique.mockResolvedValueOnce(failure);
		const response = await hosted.PATCH(req("PATCH", "http://local/api/ai/hosted-actions/c_1", { action: "confirm" }), { params });
		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({ accepted: true, completed: false, success: false, error: "task missing", action: failure });
	});

	it.each([["APPROVED", false], ["COMPLETED", true]])("reports the hosted completion state for %s", async (status, completed) => {
		mocks.hostedFindUnique.mockResolvedValueOnce({ id: "c_1", status });
		const response = await hosted.PATCH(req("PATCH", "http://local/api/ai/hosted-actions/c_1", { action: "confirm" }), { params });
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ accepted: true, completed, success: true, action: { status } });
	});

	it("hosted action decisions delegate their permission checks to the service and audit the decision", async () => {
		expect((await hosted.PATCH(req("PATCH", "http://local/api/ai/hosted-actions/c_1", { action: "approve" }), { params })).status).toBe(200);
		expect(mocks.approveHostedAction).toHaveBeenCalledWith("c_1", expect.objectContaining({ userId: "u_cust" }));
		expect(mocks.auditUserAction).toHaveBeenCalledWith("u_cust", "ai.hosted-action.update", { actionId: "c_1", decision: "approve" }, undefined, "team_1");

		const rejected = await hosted.PATCH(req("PATCH", "http://local/api/ai/hosted-actions/c_1", { action: "reject", reason: "no" }), { params });
		expect(await rejected.json()).toEqual({ success: true, action: { id: "c_1", status: "REJECTED" } });
		expect(mocks.rejectHostedAction).toHaveBeenCalledWith("c_1", expect.anything(), "no");

		mocks.confirmHostedAction.mockRejectedValueOnce(new ForbiddenError("needs server:ssh"));
		expect((await hosted.PATCH(req("PATCH", "http://local/api/ai/hosted-actions/c_1", { action: "confirm" }), { params })).status).toBe(403);
		expect((await hosted.PATCH(req("PATCH", "http://local/api/ai/hosted-actions/c_1", { action: "explode" }), { params })).status).toBe(400);
	});

	it("answers a decision on another user's card with an allowlisted receipt (P2-8)", async () => {
		const card = {
			id: "c_1", status: "APPROVED", requesterId: "someone_else", serverId: "srv_secret", targetServerIds: ["srv_secret", "srv_b"],
			teamId: "team_1", conversationId: "conv_x", messageId: "msg_x", params: JSON.stringify({ command: "cat /secret" }),
			result: "{}", errorMessage: "detail", commandRequestId: "cmd_1",
		};
		mocks.hostedFindUnique.mockResolvedValueOnce(card);
		const approved = await hosted.PATCH(req("PATCH", "http://local/api/ai/hosted-actions/c_1", { action: "approve" }), { params });
		const body = await approved.json();
		expect(body.action).toEqual({ id: "c_1", status: "APPROVED" });
		expect(JSON.stringify(body)).not.toMatch(/srv_secret|srv_b|conv_x|cat \/secret|detail/);

		mocks.rejectHostedAction.mockResolvedValueOnce({ ...card, status: "REJECTED" });
		const rejected = await hosted.PATCH(req("PATCH", "http://local/api/ai/hosted-actions/c_1", { action: "reject", reason: "no" }), { params });
		expect(await rejected.json()).toEqual({ success: true, action: { id: "c_1", status: "REJECTED" } });
	});

	it("model probing needs ai:manage and validates the credentials body", async () => {
		expect((await probe.POST(req("POST", "http://local/api/ai/models/probe", { type: "OPENAI_COMPATIBLE", baseUrl: "https://api.example.test", apiKey: "k" }))).status).toBe(403);
		routeSession.current = customerSession(["ai:manage"]);
		mocks.fetchModelsFromCredentials.mockResolvedValue([{ id: "gpt" }]);
		const res = await probe.POST(req("POST", "http://local/api/ai/models/probe", { type: "OPENAI_COMPATIBLE", baseUrl: "https://api.example.test", apiKey: "k" }));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ models: [{ id: "gpt" }] });
		expect((await probe.POST(req("POST", "http://local/api/ai/models/probe", {}))).status).toBe(400);
	});

	it("ops log reads are platform-only and approvals are audited", async () => {
		expect((await opsLog.GET(req("GET", "http://local/api/ai/ops/logs/c_1"), { params })).status).toBe(403);
		routeSession.current = platformSession({ permissions: ["ai:ops:read", "ai:ops:manage"] });
		expect(await (await opsLog.GET(req("GET", "http://local/api/ai/ops/logs/c_1"), { params })).json()).toEqual({ log: { id: "c_1" } });
		mocks.getAiOpsLog.mockResolvedValueOnce(null);
		expect((await opsLog.GET(req("GET", "http://local/api/ai/ops/logs/c_1"), { params })).status).toBe(404);

		const approved = await approve.POST(req("POST", "http://local/api/ai/ops/logs/c_1/approve", { actionId: "a1" }), { params });
		expect(await approved.json()).toEqual({ result: { ok: true } });
		expect(mocks.approveRecommendation).toHaveBeenCalledWith({ logId: "c_1", actionId: "a1", approvedBy: "u_admin" });
		expect(mocks.auditUserAction).toHaveBeenCalledWith("u_admin", "ai.ops.recommendation.approve", expect.objectContaining({ logId: "c_1", actionId: "a1", ok: true }), undefined, null);
	});
});
