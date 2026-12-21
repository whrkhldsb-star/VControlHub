import { describe, expect, it, vi } from "vitest";

const bootstrapMocks = vi.hoisted(() => ({
  withRateLimit: vi.fn(async () => ({ allowed: true, retryAfterMs: 0 })),
  authenticateServerAgent: vi.fn(async () => ({ id: "srv-win-1", operatingSystem: "WINDOWS" })),
  // Echoes whatever the route hands it, so a credential passed along would show in the reply.
  buildWindowsAgentInstaller: vi.fn((...args: string[]) => `# installer ${args.join(" ")}`),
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
  it("answers a credential with Cache-Control: no-store and an installer that does not repeat it", async () => {
    const res = await getAgentBootstrap(
      new Request("https://hub.example.com/api/agent/v1/bootstrap", {
        headers: { Authorization: "Bearer live-secret-token" },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.text();
    expect(body).toBe("# installer https://hub.example.com");
    expect(body).not.toContain("live-secret-token");
  });
});
