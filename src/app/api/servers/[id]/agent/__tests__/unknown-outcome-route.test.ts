import { beforeEach, describe, expect, it, vi } from "vitest";

import { ConflictError } from "@/lib/errors";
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
  withRateLimit: vi.fn(async () => ({ allowed: true, retryAfterMs: 0 })),
  rateLimitResponse: vi.fn(() => new Response("rate limited", { status: 429 })),
}));

const mocks = vi.hoisted(() => ({ findManagedProfile: vi.fn(), resolveUnknownOutcomeAgentJobs: vi.fn() }));
vi.mock("@/lib/server/profile-management", () => ({ findManagedProfile: mocks.findManagedProfile }));
vi.mock("@/lib/server/agent/unknown-outcome", () => ({ resolveUnknownOutcomeAgentJobs: mocks.resolveUnknownOutcomeAgentJobs }));

const { POST } = await import("../route");
const params = Promise.resolve({ id: "srv_1" });
const post = (body: unknown) => POST(new Request("https://hub.test/api/servers/srv_1/agent", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
}), { params });

/**
 * Jobs the current Agent will never report hold up its handover and the server's deletion. This is the audited
 * way to stop waiting for them, after the operator checked that their commands no longer run.
 */
describe("POST /api/servers/[id]/agent resolve-unknown-outcome-agent-jobs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    routeSession.current = customerSession(["server:write"]);
    mocks.findManagedProfile.mockResolvedValue({ id: "srv_1", teamId: "team_1" });
  });

  it("requires server:write", async () => {
    routeSession.current = customerSession(["server:read"]);
    expect((await post({ operation: "resolve-unknown-outcome-agent-jobs" })).status).toBe(403);
    expect(mocks.resolveUnknownOutcomeAgentJobs).not.toHaveBeenCalled();
  });

  it("answers 404 for a server outside the caller's profiles", async () => {
    mocks.findManagedProfile.mockResolvedValue(null);
    const confirmation = { operation: "resolve-unknown-outcome-agent-jobs", remoteWorkStopped: true, confirmDigest: "a".repeat(64) };
    expect((await post(confirmation)).status).toBe(404);
    expect(mocks.resolveUnknownOutcomeAgentJobs).not.toHaveBeenCalled();
  });

  it("reports the count and digest to confirm before any job is released", async () => {
    mocks.resolveUnknownOutcomeAgentJobs.mockRejectedValue(new ConflictError("stuck jobs", { count: 2, confirmDigest: "d".repeat(64) }, "CONFLICT"));
    const response = await post({ operation: "resolve-unknown-outcome-agent-jobs" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "CONFLICT", details: { count: 2, confirmDigest: "d".repeat(64) } });
    expect(mocks.resolveUnknownOutcomeAgentJobs).toHaveBeenCalledWith("srv_1", expect.objectContaining({ userId: "u_cust" }), { operation: "resolve-unknown-outcome-agent-jobs" });
  });

  it("passes the operator's confirmation through and returns what was released", async () => {
    mocks.resolveUnknownOutcomeAgentJobs.mockResolvedValue({ serverId: "srv_1", releasedJobs: 2 });
    const confirmation = { operation: "resolve-unknown-outcome-agent-jobs", remoteWorkStopped: true, confirmDigest: "d".repeat(64) };
    const response = await post(confirmation);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({ serverId: "srv_1", releasedJobs: 2 });
    expect(mocks.resolveUnknownOutcomeAgentJobs).toHaveBeenCalledWith("srv_1", expect.anything(), confirmation);
  });

  it("rejects a malformed confirmation", async () => {
    expect((await post({ operation: "resolve-unknown-outcome-agent-jobs", remoteWorkStopped: "yes" })).status).toBe(400);
    expect((await post({ operation: "resolve-unknown-outcome-agent-jobs", confirmDigest: "x".repeat(200) })).status).toBe(400);
    expect(mocks.resolveUnknownOutcomeAgentJobs).not.toHaveBeenCalled();
  });
});
