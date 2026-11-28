import { beforeEach, describe, expect, it, vi } from "vitest";

import { BusinessError, NotFoundError } from "@/lib/errors";
import { customerSession, routeSession } from "@/test/route-session-mock";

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
  withRateLimit: vi.fn(async () => ({ allowed: true, retryAfterMs: 0 })),
  rateLimitResponse: vi.fn(() => new Response("rate limited", { status: 429 })),
}));

const mocks = vi.hoisted(() => ({ requestConfigRollback: vi.fn() }));
vi.mock("@/lib/ai/hosted-config-rollback", () => ({ requestConfigRollback: mocks.requestConfigRollback }));

const route = await import("../hosted-actions/[id]/rollback-config/route");
const params = Promise.resolve({ id: "act_src" });
const post = (body?: unknown) =>
  route.POST(new Request("http://local/api/ai/hosted-actions/act_src/rollback-config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), { params });

describe("POST /api/ai/hosted-actions/[id]/rollback-config", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    routeSession.current = customerSession(["ai:chat", "server:ssh", "command:create"]);
    mocks.requestConfigRollback.mockResolvedValue({ created: true, action: { id: "act_rb", status: "PENDING_APPROVAL" } });
  });

  it("proposes a rollback card for the session's own source action (201) and passes force through", async () => {
    const response = await post({ force: true, reason: "undo" });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ success: true, created: true, action: { id: "act_rb", status: "PENDING_APPROVAL" } });
    expect(mocks.requestConfigRollback).toHaveBeenCalledWith("act_src", routeSession.current, { force: true, reason: "undo" });
  });

  it("answers an already open rollback with 200", async () => {
    mocks.requestConfigRollback.mockResolvedValueOnce({ created: false, action: { id: "act_open", status: "PENDING_APPROVAL" } });
    expect((await post({})).status).toBe(200);
  });

  it("requires the ai:chat permission", async () => {
    routeSession.current = customerSession([]);
    expect((await post({})).status).toBe(403);
    expect(mocks.requestConfigRollback).not.toHaveBeenCalled();
  });

  it("refuses unknown body fields", async () => {
    expect((await post({ force: true, backupId: "../../etc" })).status).toBe(400);
    expect(mocks.requestConfigRollback).not.toHaveBeenCalled();
  });

  it("maps service refusals to errors", async () => {
    mocks.requestConfigRollback.mockRejectedValueOnce(new NotFoundError("missing"));
    expect((await post({})).status).toBe(404);
    mocks.requestConfigRollback.mockRejectedValueOnce(new BusinessError("not applied"));
    expect((await post({})).status).toBeGreaterThanOrEqual(400);
  });
});
