import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  withRateLimit: vi.fn(), authenticateServerAgent: vi.fn(), buildWindowsAgentInstaller: vi.fn(), buildNativeWindowsAgentInstaller: vi.fn(),
  baseUrl: "https://hub.example",
}));
vi.mock("@/lib/http/rate-limit-presets", () => ({ AGENT_POLL_LIMIT: { maxRequests: 10, windowMs: 1000 }, withRateLimit: mocks.withRateLimit }));
vi.mock("@/lib/server/agent-service", () => ({
  authenticateServerAgent: mocks.authenticateServerAgent,
  buildWindowsAgentInstaller: mocks.buildWindowsAgentInstaller,
  buildNativeWindowsAgentInstaller: mocks.buildNativeWindowsAgentInstaller,
}));
vi.mock("@/lib/config/env", () => ({ config: { app: { get baseUrl() { return mocks.baseUrl; } } } }));

const route = await import("../route");
const get = (authorization?: string) => route.GET(new Request("http://local/api/agent/v1/bootstrap", { headers: authorization ? { authorization } : {} }));
const UNIFIED = "vca_server_unified-" + "a".repeat(43);

describe("GET /api/agent/v1/bootstrap", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.baseUrl = "https://hub.example";
    mocks.withRateLimit.mockResolvedValue({ allowed: true, retryAfterMs: 0 });
    mocks.authenticateServerAgent.mockResolvedValue({ id: "srv_1", operatingSystem: "WINDOWS" });
    mocks.buildWindowsAgentInstaller.mockReturnValue("# installer script");
    mocks.buildNativeWindowsAgentInstaller.mockReturnValue("# native installer");
  });

  it("serves the script installer, which never holds the credential, to the credential of a script install", async () => {
    const res = await get("Bearer agent-token");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe("# installer script");
    expect(mocks.authenticateServerAgent).toHaveBeenCalledWith("agent-token");
    expect(mocks.buildWindowsAgentInstaller).toHaveBeenCalledWith("https://hub.example");
    expect(mocks.buildNativeWindowsAgentInstaller).not.toHaveBeenCalled();
  });

  it("serves the native installer, which never holds the credential, to a unified credential of a Windows server", async () => {
    const res = await get("Bearer " + UNIFIED);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe("# native installer");
    expect(mocks.authenticateServerAgent).toHaveBeenCalledWith(UNIFIED);
    expect(mocks.buildNativeWindowsAgentInstaller).toHaveBeenCalledWith("https://hub.example");
    expect(mocks.buildWindowsAgentInstaller).not.toHaveBeenCalled();
  });

  it("answers 503 while no native build is pinned for an HTTPS hub", async () => {
    mocks.buildNativeWindowsAgentInstaller.mockReturnValue(null);
    const res = await get("Bearer " + UNIFIED);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "No native Agent build is pinned for an HTTPS hub" });
  });

  it("rejects unknown tokens, non-Windows agents, rate limits and a missing hub URL", async () => {
    mocks.authenticateServerAgent.mockResolvedValueOnce(null);
    expect((await get("Bearer bad")).status).toBe(401);
    mocks.authenticateServerAgent.mockResolvedValueOnce({ id: "srv_2", operatingSystem: "LINUX" });
    expect((await get("Bearer linux")).status).toBe(404);
    mocks.authenticateServerAgent.mockResolvedValueOnce({ id: "srv_2", operatingSystem: "LINUX" });
    expect((await get("Bearer " + UNIFIED)).status).toBe(404);
    mocks.withRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterMs: 4000 });
    const limited = await get("Bearer agent-token");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("4");
    mocks.baseUrl = "";
    expect((await get("Bearer agent-token")).status).toBe(503);
    expect(mocks.buildWindowsAgentInstaller).not.toHaveBeenCalled();
    expect(mocks.buildNativeWindowsAgentInstaller).not.toHaveBeenCalled();
  });
});
