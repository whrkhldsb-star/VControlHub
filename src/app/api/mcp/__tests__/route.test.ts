import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  verifyApiToken: vi.fn(),
  loadApiTokenOwnerSession: vi.fn(),
  getServerInventory: vi.fn(),
  metricRows: vi.fn(),
}));

vi.mock("@/lib/auth/api-token-verification", async (original) => ({
  ...await original<typeof import("@/lib/auth/api-token-verification")>(), verifyApiToken: mocks.verifyApiToken,
}));
vi.mock("@/lib/auth/owner-session", async (original) => ({
  ...await original<typeof import("@/lib/auth/owner-session")>(), loadApiTokenOwnerSession: mocks.loadApiTokenOwnerSession,
}));
vi.mock("@/lib/settings/request-locale", () => ({ requestLocale: async () => "en" }));
vi.mock("@/lib/http/rate-limit-presets", async (original) => ({
  ...await original<typeof import("@/lib/http/rate-limit-presets")>(),
  withRateLimit: async () => ({ allowed: true, retryAfterMs: 0, remaining: 99 }),
}));
vi.mock("@/lib/server/inventory", () => ({ getServerInventory: mocks.getServerInventory }));
vi.mock("@/lib/db", () => ({ prisma: { serverMetricLatest: { findMany: mocks.metricRows } } }));

const route = await import("../route");

const HUB = "https://hub.test";
const MCP_SCOPES = ["server:read", "command:read", "command:create", "task:read"];
const EVERY_PERMISSION = [...MCP_SCOPES, "command:execute", "command:approve"];

function post(body: unknown, headers: Record<string, string> = {}) {
  return new Request(`${HUB}/api/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer whr_test", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function rpc(method: string, params?: unknown, id: number | string = 1) {
  return { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) };
}

function presentToken(scopes: string[], ownerPermissions = EVERY_PERMISSION) {
  mocks.verifyApiToken.mockResolvedValue({ userId: "u_owner", teamId: "team_1", scopes, tokenId: "tok_1" });
  mocks.loadApiTokenOwnerSession.mockResolvedValue({
    userId: "u_owner", username: "owner", roles: [], permissions: ownerPermissions, currentTeamId: "team_1", mustChangePassword: false,
  });
}

async function toolNames(scopes: string[], ownerPermissions?: string[]) {
  presentToken(scopes, ownerPermissions);
  const response = await route.POST(post(rpc("tools/list")));
  const body = await response.json();
  return (body.result.tools as Array<{ name: string }>).map((tool) => tool.name);
}

describe("POST /api/mcp", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("NEXT_PUBLIC_APP_URL", HUB);
    presentToken(MCP_SCOPES);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("answers GET and DELETE with 405 and Allow: POST: there is no event stream and no session", async () => {
    for (const handler of [route.GET, route.DELETE]) {
      const response = await handler(new Request(`${HUB}/api/mcp`, { headers: { authorization: "Bearer whr_test" } }));
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
      expect((await response.json()).error.code).toBe(-32000);
    }
  });

  it("refuses a request without a token with a Bearer challenge, also when it carries a session cookie and CSRF pair", async () => {
    const sessions: Array<Record<string, string>> = [{}, { cookie: "vps-session=a.b.c-cookie-session-value; csrf_token=t1", "x-csrf-token": "t1" }];
    for (const headers of sessions) {
      const request = new Request(`${HUB}/api/mcp`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(rpc("tools/list")) });
      const response = await route.POST(request);
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe("Bearer");
    }
    expect(mocks.verifyApiToken).not.toHaveBeenCalled();
  });

  it("refuses an unknown token with 401 and an invalid_token challenge", async () => {
    mocks.verifyApiToken.mockResolvedValue(null);
    const response = await route.POST(post(rpc("initialize", { protocolVersion: "2025-06-18" })));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
  });

  it("refuses a page on another origin before looking the token up, and takes one from the hub's own origin", async () => {
    const foreign = await route.POST(post(rpc("ping"), { origin: "https://evil.example" }));
    expect(foreign.status).toBe(403);
    expect(mocks.verifyApiToken).not.toHaveBeenCalled();
    const own = await route.POST(post(rpc("ping"), { origin: HUB }));
    expect(own.status).toBe(200);
    expect(await own.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  });

  it("refuses a token that holds none of the endpoint's scopes", async () => {
    presentToken(["image:write"]);
    const response = await route.POST(post(rpc("tools/list")));
    expect(response.status).toBe(403);
  });

  it("refuses an unsupported MCP-Protocol-Version header with 400", async () => {
    const response = await route.POST(post(rpc("tools/list"), { "mcp-protocol-version": "1999-01-01" }));
    expect(response.status).toBe(400);
    expect((await route.POST(post(rpc("ping"), { "mcp-protocol-version": "2025-03-26" }))).status).toBe(200);
  });

  it("answers malformed JSON with a parse error and a batch or a request without jsonrpc 2.0 as invalid", async () => {
    const malformed = await route.POST(post("{not json"));
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32700 } });
    for (const body of [[rpc("ping")], { id: 1, method: "ping" }, { jsonrpc: "2.0", id: null, method: "ping" }, { jsonrpc: "2.0", id: 1, method: "ping", params: "x" }]) {
      const response = await route.POST(post(body));
      expect(response.status).toBe(400);
      expect((await response.json()).error.code).toBe(-32600);
    }
  });

  it("acknowledges a notification and a client response with 202 and no body", async () => {
    for (const body of [{ jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 3 } }, { jsonrpc: "2.0", id: 7, result: {} }]) {
      const response = await route.POST(post(body));
      expect(response.status).toBe(202);
      expect(await response.text()).toBe("");
    }
  });

  it("negotiates the protocol version: a supported one is echoed, any other answered with the newest", async () => {
    const versions = [["2025-06-18", "2025-06-18"], ["2025-03-26", "2025-03-26"], ["2024-11-05", "2025-06-18"], ["2099-01-01", "2025-06-18"]];
    for (const [requested, expected] of versions) {
      const response = await route.POST(post(rpc("initialize", { protocolVersion: requested, capabilities: {}, clientInfo: { name: "test", version: "1" } })));
      const { result } = await response.json();
      expect(result.protocolVersion).toBe(expected);
      expect(result.capabilities).toEqual({ tools: { listChanged: false } });
      expect(result.serverInfo.name).toBe("vcontrolhub");
      expect(result.instructions).toContain("list_servers");
      expect(result.instructions).toContain("list_services, read_service_log and change_service");
    }
    const missing = await route.POST(post(rpc("initialize", {})));
    expect((await missing.json()).error.code).toBe(-32602);
  });

  it("says with run_command whether this token runs commands itself or files them for a person", async () => {
    const described = async (scopes: string[]) => {
      presentToken(scopes);
      const { result } = await (await route.POST(post(rpc("tools/list")))).json();
      return (result.tools as Array<{ name: string; description: string }>).find((tool) => tool.name === "run_command")!.description;
    };
    expect(await described(MCP_SCOPES)).toMatch(/This token does not hold command:execute: every command it files waits for a person\.$/);
    expect(await described([...MCP_SCOPES, "command:execute"])).toMatch(/This token holds command:execute\.$/);
  });

  it("says with change_service and read_service_log what this token may do with them", async () => {
    const described = async (scopes: string[], name: string) => {
      presentToken(scopes);
      const { result } = await (await route.POST(post(rpc("tools/list")))).json();
      return (result.tools as Array<{ name: string; description: string }>).find((tool) => tool.name === name)!.description;
    };
    expect(await described(MCP_SCOPES, "change_service")).toMatch(/every command it files waits for a person\.$/);
    expect(await described(["server:read"], "read_service_log")).toMatch(/This token does not hold command:read: it cannot read a service's log\.$/);
    expect(await described(MCP_SCOPES, "read_service_log")).toMatch(/This token holds command:read\.$/);
  });

  it("answers an unknown method with method-not-found under the request's id", async () => {
    const response = await route.POST(post(rpc("resources/list", {}, "req-9")));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ jsonrpc: "2.0", id: "req-9", error: { code: -32601 } });
  });

  it("lists only the tools the token may call, as its scopes and its owner's current permissions both allow", async () => {
    expect(await toolNames(["server:read"])).toEqual(["list_servers", "get_server_status", "list_services", "read_service_log"]);
    // The broad read scope opens every reading tool and none that writes.
    expect(await toolNames(["read"])).toEqual(["list_servers", "get_server_status", "list_services", "read_service_log", "get_command_result", "list_recent_tasks"]);
    expect(await toolNames(MCP_SCOPES)).toEqual([
      "list_servers", "get_server_status", "list_services", "read_service_log", "change_service", "run_command", "get_command_result", "cancel_command", "list_recent_tasks",
    ]);
    // Filing commands without seeing servers: a change, never a read of the list or a log.
    expect(await toolNames(["command:create"])).toEqual(["change_service", "run_command", "cancel_command"]);
    // A scope the owner no longer holds grants nothing.
    expect(await toolNames(MCP_SCOPES, ["server:read", "command:read", "task:read"])).toEqual(["list_servers", "get_server_status", "list_services", "read_service_log", "get_command_result", "list_recent_tasks"]);
  });

  it("publishes each tool's argument schema as a strict JSON Schema object", async () => {
    const response = await route.POST(post(rpc("tools/list")));
    const tools = (await response.json()).result.tools as Array<{ name: string; inputSchema: Record<string, unknown>; annotations: Record<string, unknown> }>;
    const run = tools.find((tool) => tool.name === "run_command")!;
    expect(run.inputSchema).toMatchObject({ type: "object", required: ["servers", "command"], additionalProperties: false });
    expect(run.inputSchema).not.toHaveProperty("$schema");
    expect(run.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.find((tool) => tool.name === "list_servers")!.annotations).toMatchObject({ readOnlyHint: true });
  });

  it("lists servers from the inventory with their newest stored metrics", async () => {
    mocks.getServerInventory.mockResolvedValue({
      servers: [
        { id: "s1", name: "web-1", host: "203.0.113.10", operatingSystem: "LINUX", managementMode: "AGENT", enabled: true, tags: ["prod"], agent: { online: true, lastSeenAt: "2026-12-21T01:00:00.000Z" } },
        { id: "s2", name: "win-1", host: "203.0.113.11", operatingSystem: "WINDOWS", managementMode: "DIRECT", enabled: false, tags: [], agent: { online: false, lastSeenAt: null } },
      ],
      stats: { matching: 2 }, pageSize: 12, query: { page: 1 },
    });
    mocks.metricRows.mockResolvedValue([{
      serverId: "s1", checkedAt: new Date("2026-12-21T01:00:05Z"), online: true, offlineReason: null, metricsAt: new Date("2026-12-21T01:00:00Z"),
      cpuUsage: 12.345, load1: 0.5, load5: 0.4, load15: 0.3, memUsage: 50, memUsedMb: 1024, memTotalMb: 2048,
      diskUsage: 91.26, diskUsedBytes: 9e10, diskTotalBytes: 1e11, uptimeSeconds: 3600,
    }]);
    const response = await route.POST(post(rpc("tools/call", { name: "list_servers", arguments: { query: "web" } })));
    const { result } = await response.json();
    expect(result.isError).toBeUndefined();
    const listed = JSON.parse(result.content[0].text);
    expect(mocks.getServerInventory).toHaveBeenCalledWith(expect.objectContaining({ userId: "u_owner", currentTeamId: "team_1", permissions: ["server:read"] }), { query: "web", page: 1 });
    expect(listed.total).toBe(2);
    expect(listed.servers[0]).toEqual({
      id: "s1", name: "web-1", host: "203.0.113.10", operatingSystem: "LINUX", management: "agent", enabled: true, tags: ["prod"],
      agent: { online: true, lastSeenAt: "2026-12-21T01:00:00.000Z" },
      metrics: { online: true, checkedAt: "2026-12-21T01:00:05.000Z", sampledAt: "2026-12-21T01:00:00.000Z", cpuPercent: 12.3, memoryPercent: 50, diskPercent: 91.3, load1: 0.5 },
    });
    expect(listed.servers[1]).toMatchObject({ id: "s2", management: "ssh", agent: null, metrics: null });
  });
});
