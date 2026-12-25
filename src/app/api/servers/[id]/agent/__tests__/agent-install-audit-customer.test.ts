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
  withRateLimit: vi.fn(async () => ({ allowed: true, retryAfterMs: 0 })),
  rateLimitResponse: vi.fn(() => new Response("rate limited", { status: 429 })),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const mocks = vi.hoisted(() => ({
  findManagedProfile: vi.fn(),
  auditUserAction: vi.fn(),
  prepareWindowsAgentInstall: vi.fn(),
  installServerAgent: vi.fn(),
}));
vi.mock("@/lib/server/profile-management", () => ({ findManagedProfile: mocks.findManagedProfile }));
vi.mock("@/lib/auth/audit-log", async (original) => ({ ...await original<object>(), auditUserAction: mocks.auditUserAction }));
vi.mock("@/lib/server/agent-service", () => ({
  prepareWindowsAgentInstall: mocks.prepareWindowsAgentInstall,
  installServerAgent: mocks.installServerAgent,
}));
vi.mock("@/lib/server/host-address", () => ({ isLocalHostLiteral: () => false }));

const { POST } = await import("../route");
const params = Promise.resolve({ id: "srv_1" });
const post = (body: unknown) => POST(new Request("https://hub.test/api/servers/srv_1/agent", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
}), { params });

/**
 * A platform administrator working in the all-customers view has no current customer. The audit entry of an Agent
 * install still belongs to the server's customer, whose administrators review that server's history.
 */
describe("POST /api/servers/[id]/agent audit attribution", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    routeSession.current = platformSession();
  });

  it("records a Windows install command under the server's customer", async () => {
    mocks.findManagedProfile.mockResolvedValue({ id: "srv_1", teamId: "team_7", operatingSystem: "WINDOWS", managementMode: "AGENT", host: "203.0.113.9" });
    mocks.prepareWindowsAgentInstall.mockResolvedValue({ installCommand: "irm …", expiresAt: new Date().toISOString() });
    expect((await post({ operation: "install-command" })).status).toBe(200);
    expect(mocks.auditUserAction).toHaveBeenCalledWith("u_admin", "server.agent_install_command", { serverId: "srv_1" }, undefined, "team_7");
  });

  it("records a Linux Agent reinstall under the server's customer", async () => {
    mocks.findManagedProfile.mockResolvedValue({ id: "srv_1", teamId: "team_7", operatingSystem: "LINUX", managementMode: "AGENT", host: "203.0.113.9" });
    expect((await post({ operation: "reinstall" })).status).toBe(200);
    expect(mocks.auditUserAction).toHaveBeenCalledWith("u_admin", "server.agent_reinstall", { serverId: "srv_1" }, undefined, "team_7");
  });
});
