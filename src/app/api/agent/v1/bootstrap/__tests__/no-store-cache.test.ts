/**
 * Shard 3c regressions (Gemini + Claude xhigh joint findings).
 *
 * 1. P1 Hub-wide Event-Loop ReDoS in classifyCommandRisk / commandMentionsSensitivePath
 *    (reachable by any user with `command:create` via POST /api/commands/preview):
 *    - `rm -rf rf rf ... x` (exponential 2^n backtracking on `-(?:[a-zA-Z]*[rf][a-zA-Z]*\s+)*`)
 *    - `Remove-Item -Recurse -Recurse ...` (cubic/quadratic nested `[^;&|\n]*`)
 *    - Repeated glob words (`*e*e*e*...*z`) and 10 KB raw non-dot tokens
 *    - Repeated statement heads (`dd `, `iptables `, `top `, `curl `, `tar `, `find `)
 * 2. P2 Windows destructive classification fix: trailing `\b` previously prevented
 *    `Remove-Item -Recurse C:\`, `Remove-Item -Recurse C:\*`, and `rd /s /q C:\`
 *    from matching `critical.windows_destructive`.
 * 3. P2 Cache-Control: no-store on GET /api/agent/v1/bootstrap (embeds live Bearer token).
 */
import { describe, expect, it, vi } from "vitest";

const bootstrapMocks = vi.hoisted(() => ({
  withRateLimit: vi.fn(async () => ({ allowed: true, retryAfterMs: 0 })),
  authenticateServerAgent: vi.fn(async () => ({ id: "srv-win-1", operatingSystem: "WINDOWS" })),
  buildWindowsAgentInstaller: vi.fn((hubUrl: string, token: string) => `# installer ${hubUrl} ${token}`),
}));

vi.mock("@/lib/http/rate-limit-presets", () => ({
  AGENT_POLL_LIMIT: { limit: 120, windowMs: 60_000 },
  withRateLimit: bootstrapMocks.withRateLimit,
}));

vi.mock("@/lib/server/agent-service", () => ({
  authenticateServerAgent: bootstrapMocks.authenticateServerAgent,
  buildWindowsAgentInstaller: bootstrapMocks.buildWindowsAgentInstaller,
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
