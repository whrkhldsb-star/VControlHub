import { beforeEach, describe, expect, it, vi } from "vitest";

import { BusinessError, NotFoundError } from "@/lib/errors";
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
  UPLOAD_CHUNK_LIMIT: { maxRequests: 1000, windowMs: 60_000 },
  AGENT_POLL_LIMIT: { maxRequests: 1000, windowMs: 60_000 },
  withRateLimit: vi.fn(async () => ({ allowed: true, retryAfterMs: 0 })),
  rateLimitResponse: vi.fn(() => new Response("rate limited", { status: 429 })),
}));

const mocks = vi.hoisted(() => ({ transferServerToCustomer: vi.fn(), previewServerTransfer: vi.fn() }));
vi.mock("@/lib/server/transfer", () => ({ transferServerToCustomer: mocks.transferServerToCustomer, previewServerTransfer: mocks.previewServerTransfer }));

const route = await import("../route");
const post = (body: unknown) => route.POST(new Request("http://local/api/servers/srv_1/transfer", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), { params: Promise.resolve({ id: "srv_1" }) });

describe("POST /api/servers/[id]/transfer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    routeSession.current = platformSession();
    mocks.transferServerToCustomer.mockResolvedValue({ server: { id: "srv_1", teamId: "team_2" } });
  });

  it("needs team:manage and a non-empty target", async () => {
    routeSession.current = customerSession(["server:write"]);
    expect((await post({ teamId: "team_2", credentialsRotated: true, previousTeamId: "team_1" })).status).toBe(403);
    routeSession.current = platformSession();
    expect((await post({ teamId: "" })).status).toBe(400);
    expect((await post({})).status).toBe(400);
    expect(mocks.transferServerToCustomer).not.toHaveBeenCalled();
  });

  it("delegates to the transfer service with the caller's session and surfaces its refusals", async () => {
    const res = await post({ teamId: " team_2 ", credentialsRotated: true, previousTeamId: "team_1" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, server: { id: "srv_1", teamId: "team_2" } });
    expect(mocks.transferServerToCustomer).toHaveBeenCalledWith("srv_1", "team_2", expect.objectContaining({ userId: "u_admin" }), expect.objectContaining({ credentialsRotated: true }));
    mocks.transferServerToCustomer.mockRejectedValueOnce(new BusinessError("still in use"));
    expect((await post({ teamId: "team_2", credentialsRotated: true, previousTeamId: "team_1" })).status).toBe(422);
    mocks.transferServerToCustomer.mockRejectedValueOnce(new NotFoundError("no such team"));
    expect((await post({ teamId: "team_x", credentialsRotated: true, previousTeamId: "team_1" })).status).toBe(404);
  });
});

describe("GET /api/servers/[id]/transfer", () => {
  const get = () => route.GET(new Request("http://local/api/servers/srv_1/transfer"), { params: Promise.resolve({ id: "srv_1" }) });

  beforeEach(() => {
    vi.clearAllMocks();
    routeSession.current = platformSession();
  });

  it("dry-runs the transfer for a platform administrator and changes nothing", async () => {
    const preview = { serverId: "srv_1", teamId: "team_1", blockers: [{ kind: "shares", count: 1 }], sshKeyBound: false, gatewayActive: false, lostFileReceipts: 0 };
    mocks.previewServerTransfer.mockResolvedValue(preview);
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(preview);
    expect(mocks.previewServerTransfer).toHaveBeenCalledWith("srv_1", expect.objectContaining({ userId: "u_admin" }));
    expect(mocks.transferServerToCustomer).not.toHaveBeenCalled();

    routeSession.current = customerSession(["server:write"]);
    expect((await get()).status).toBe(403);
  });
});
