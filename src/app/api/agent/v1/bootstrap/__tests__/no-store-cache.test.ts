import { describe, expect, it, vi } from "vitest";

const bootstrapMocks = vi.hoisted(() => ({
  withRateLimit: vi.fn(async () => ({ allowed: true, retryAfterMs: 0 })),
  authenticateServerAgent: vi.fn(async () => ({ id: "srv-win-1", operatingSystem: "WINDOWS" })),
  buildWindowsAgentInstaller: vi.fn((hubUrl: string, token: string) => `# installer ${hubUrl} ${token}`),
  buildNativeWindowsAgentInstaller: vi.fn(),
}));

vi.mock("@/lib/http/rate-limit-presets", () => ({
  AGENT_POLL_LIMIT: { limit: 120, windowMs: 60_000 },
  withRateLimit: bootstrapMocks.withRateLimit,
}));

vi.mock("@/lib/server/agent-service", () => ({
  authenticateServerAgent: bootstrapMocks.authenticateServerAgent,
  buildWindowsAgentInstaller: bootstrapMocks.buildWindowsAgentInstaller,
  buildNativeWindowsAgentInstaller: bootstrapMocks.buildNativeWindowsAgentInstaller,
}));

vi.mock("@/lib/config/env", () => ({
  config: { app: { baseUrl: "https://hub.example.com" } },
}));
import { GET as getAgentBootstrap } from "@/app/api/agent/v1/bootstrap/route";

describe("GET /api/agent/v1/bootstrap Cache-Control hardening", () => {
  it("sets Cache-Control: no-store on responses embedding the agent Bearer token", async () => {
    const res = await getAgentBootstrap(
      new Request("https://hub.example.com/api/agent/v1/bootstrap", {
        headers: { Authorization: "Bearer live-secret-token" },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toContain("live-secret-token");
  });
});
