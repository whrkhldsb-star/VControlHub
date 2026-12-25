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

const mocks = vi.hoisted(() => ({ findManagedProfile: vi.fn(), resolveOrphanedFileWrites: vi.fn() }));
vi.mock("@/lib/server/profile-management", () => ({ findManagedProfile: mocks.findManagedProfile }));
vi.mock("@/lib/storage/agent-file-queue", () => ({ resolveOrphanedFileWrites: mocks.resolveOrphanedFileWrites }));

const { POST } = await import("../agent/route");
const params = Promise.resolve({ id: "srv_1" });
const post = (body: unknown) => POST(new Request("https://hub.test/api/servers/srv_1/agent", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
}), { params });

/**
 * A share that was unmounted or replaced can leave write fences no pairing reaches any more. They block deleting
 * the server; this is the audited way to clear them without moving the server to another customer.
 */
describe("POST /api/servers/[id]/agent resolve-orphaned-file-fences", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    routeSession.current = customerSession(["server:write"]);
    mocks.findManagedProfile.mockResolvedValue({ id: "srv_1", teamId: "team_1" });
  });

  it("requires server:write", async () => {
    routeSession.current = customerSession(["server:read"]);
    expect((await post({ operation: "resolve-orphaned-file-fences" })).status).toBe(403);
    expect(mocks.resolveOrphanedFileWrites).not.toHaveBeenCalled();
  });

  it("answers 404 for a server outside the caller's profiles", async () => {
    mocks.findManagedProfile.mockResolvedValue(null);
    expect((await post({ operation: "resolve-orphaned-file-fences", fileAgentStopped: true, confirmDigest: "a".repeat(64) })).status).toBe(404);
    expect(mocks.resolveOrphanedFileWrites).not.toHaveBeenCalled();
  });

  it("reports the count and digest to confirm before anything is cleared", async () => {
    mocks.resolveOrphanedFileWrites.mockRejectedValue(new ConflictError("lost writes", { count: 2, confirmDigest: "d".repeat(64) }, "FILE_AGENT_LOST_WRITES"));
    const response = await post({ operation: "resolve-orphaned-file-fences" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "FILE_AGENT_LOST_WRITES", details: { count: 2, confirmDigest: "d".repeat(64) } });
    expect(mocks.resolveOrphanedFileWrites).toHaveBeenCalledWith("srv_1", expect.objectContaining({ userId: "u_cust" }), { operation: "resolve-orphaned-file-fences" });
  });

  it("passes the operator's confirmation through and returns what was cleared", async () => {
    const cleared = { serverId: "srv_1", orphaned: true, clearedCalls: 0, clearedFences: 2 };
    mocks.resolveOrphanedFileWrites.mockResolvedValue(cleared);
    const confirmation = { operation: "resolve-orphaned-file-fences", fileAgentStopped: true, confirmDigest: "d".repeat(64) };
    const response = await post(confirmation);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toMatchObject(cleared);
    expect(mocks.resolveOrphanedFileWrites).toHaveBeenCalledWith("srv_1", expect.anything(), confirmation);
  });

  it("rejects a malformed confirmation", async () => {
    expect((await post({ operation: "resolve-orphaned-file-fences", fileAgentStopped: "yes" })).status).toBe(400);
    expect((await post({ operation: "resolve-orphaned-file-fences", confirmDigest: "x".repeat(200) })).status).toBe(400);
    expect(mocks.resolveOrphanedFileWrites).not.toHaveBeenCalled();
  });
});
