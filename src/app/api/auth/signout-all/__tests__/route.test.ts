import { beforeEach, describe, expect, it, vi } from "vitest";

import { platformSession, routeSession } from "@/test/route-session-mock";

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
  AGENT_POLL_LIMIT: { maxRequests: 1000, windowMs: 60_000 },
  withRateLimit: vi.fn(async () => ({ allowed: true, retryAfterMs: 0 })),
  rateLimitResponse: vi.fn(() => new Response("rate limited", { status: 429 })),
}));

const mocks = vi.hoisted(() => ({ bumpUserSessionEpoch: vi.fn(), auditUserAction: vi.fn(), publishUserSignoutAll: vi.fn() }));
vi.mock("@/lib/auth/session", () => ({
  bumpUserSessionEpoch: mocks.bumpUserSessionEpoch,
  getSessionCookieName: () => "vch_session",
  getPending2faCookieName: () => "vch_pending_2fa",
}));
vi.mock("@/lib/auth/audit-log", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/auth/audit-log")>(), auditUserAction: mocks.auditUserAction }));
vi.mock("@/lib/ws/session-signout", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/ws/session-signout")>(), publishUserSignoutAll: mocks.publishUserSignoutAll,
}));

const route = await import("../route");
const post = () => route.POST(new Request("http://local/api/auth/signout-all", { method: "POST" }));

describe("POST /api/auth/signout-all", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    routeSession.current = platformSession();
    mocks.bumpUserSessionEpoch.mockResolvedValue({ revokedApiTokens: 0 });
  });

  it("is only for a signed-in account", async () => {
    routeSession.current = null;
    expect((await post()).status).toBe(401);
    expect(mocks.bumpUserSessionEpoch).not.toHaveBeenCalled();
  });

  it("retires every session of the account and clears this browser's cookies", async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(mocks.bumpUserSessionEpoch).toHaveBeenCalledWith("u_admin");
    // Every open notification, terminal and desktop socket of the account hears it.
    expect(mocks.publishUserSignoutAll).toHaveBeenCalledWith("u_admin");
    expect(mocks.auditUserAction).toHaveBeenCalledWith("u_admin", "auth.signout_all", expect.objectContaining({ username: "admin" }), "WARNING", null);
  });

  it("S5-P1-1 · reports the API tokens it revoked, in the answer and in the audit entry", async () => {
    mocks.bumpUserSessionEpoch.mockResolvedValueOnce({ revokedApiTokens: 4 });
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, revokedApiTokens: 4 });
    expect(mocks.auditUserAction).toHaveBeenCalledWith("u_admin", "auth.signout_all", expect.objectContaining({ revokedApiTokens: 4 }), "WARNING", null);
  });

  it("clears this browser's cookies with the sign-out", async () => {
    const res = await post();
    const cleared = res.headers.getSetCookie().map((cookie) => cookie.split("=")[0]);
    expect(cleared).toEqual(expect.arrayContaining(["vch_session", "csrf_token", "vch_pending_2fa"]));
    for (const cookie of res.headers.getSetCookie()) expect(cookie).toMatch(/Max-Age=0/i);
  });
});
