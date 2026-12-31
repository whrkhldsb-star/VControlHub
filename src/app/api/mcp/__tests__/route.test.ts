import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Ajv from "ajv";
import { listTokenOperations } from "@/lib/openapi/token-operations";
import { routeAction } from "@/lib/operations/tool-groups";

const mocks = vi.hoisted(() => ({
  verifyApiToken: vi.fn(),
  loadApiTokenOwnerSession: vi.fn(),
  getServerInventory: vi.fn(),
  getServerDiagnosis: vi.fn(),
  metricRows: vi.fn(),
  purge: vi.fn(),
  claim: vi.fn(),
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
vi.mock("@/lib/server/diagnosis", () => ({ getServerDiagnosis: mocks.getServerDiagnosis }));
vi.mock("@/lib/share-link/service", () => ({
  SHARE_LINK_MAX_PAGE_SIZE: 200, SHARE_LINK_STATUS_FILTERS: ["active", "revoked", "expired"],
  previewInactiveSharePurge: async () => ({ links: 3, revision: "a".repeat(64) }),
  purgeInactiveShareLinks: mocks.purge,
}));
vi.mock("next/server", async original => ({ ...await original<typeof import("next/server")>(), after: vi.fn() }));
vi.mock("@/lib/sync/service-crud", () => ({
  getSyncJob: async () => ({ id: "mirror-job", syncType: "MIRROR", deleteOrphans: true }),
  assertExistingSyncJobReach: vi.fn(),
}));
vi.mock("@/lib/sync/service-runtime", () => ({
  previewSyncRun: async () => ({ revision: "b".repeat(64), highLoss: true }),
  claimSyncJob: mocks.claim,
}));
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
      expect(result.instructions).toContain('servers with {"action":"list"}');
      expect(result.instructions).toContain("services for service lists");
    }
    const missing = await route.POST(post(rpc("initialize", {})));
    expect((await missing.json()).error.code).toBe(-32602);
  });

  it("explains the verified token's approval mode and excludes actions requiring missing grants", async () => {
    const tools = async (scopes: string[]) => {
      presentToken(scopes);
      const { result } = await (await route.POST(post(rpc("tools/list")))).json();
      return Object.fromEntries(result.tools.map((tool: { name: string }) => [tool.name, tool]));
    };
    const readOnly = await tools(["server:read"]);
    expect(readOnly.servers.inputSchema.properties.action.enum).toEqual(["list", "status", "probe", "diagnosis"]);
    expect(readOnly.services.inputSchema.properties.action.enum).toEqual(["list"]);
    expect(readOnly.api.annotations.readOnlyHint).toBe(true);
    const create = await tools(MCP_SCOPES);
    expect(create.commands.description).toContain("every command it files waits for a person");
    expect(create.services.description).toContain("every command it files waits for a person");
    const execute = await tools([...MCP_SCOPES, "command:execute"]);
    expect(execute.commands.description).toContain("High and critical risk commands wait for approval");
    expect(execute.services.inputSchema.properties.action.enum).toEqual(["list", "log", "change"]);
  });

  it("answers an unknown method with method-not-found under the request's id", async () => {
    const response = await route.POST(post(rpc("resources/list", {}, "req-9")));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ jsonrpc: "2.0", id: "req-9", error: { code: -32601 } });
  });

  it("lists only the tools the token may call, as its scopes and its owner's current permissions both allow", async () => {
    expect(await toolNames(["server:read"])).toEqual(["servers", "services", "api"]);
    expect(await toolNames(["read"])).toEqual(["servers", "services", "commands", "tasks", "api"]);
    expect(await toolNames(MCP_SCOPES)).toEqual(["servers", "services", "commands", "tasks", "api"]);
    expect(await toolNames(["command:create"])).toEqual(["services", "commands", "api"]);
    expect(await toolNames(MCP_SCOPES, ["server:read"])).toEqual(["servers", "services", "api"]);
    expect(await toolNames(["ticket:read"], ["ticket:read"])).toEqual(["api"]);
  });

  it("keeps each grouped action aligned with the corresponding OpenAPI permission groups", async () => {
    for (const scopes of [["server:read"], ["command:create"], ["command:read"], ["command:execute"], ["read"], EVERY_PERMISSION]) {
      presentToken(scopes);
      const response = await route.POST(post(rpc("tools/list")));
      const { tools } = (await response.json()).result;
      const groups = new Map<string, string[]>(tools.map((tool: { name: string; inputSchema: { properties: { action: { enum: string[] } } } }) =>
        [tool.name, tool.inputSchema.properties.action.enum]));
      for (const operation of listTokenOperations()) {
        const address = routeAction(operation);
        if (!address) continue;
        const listed = groups.get(address.group)?.includes(address.action) ?? false;
        const granted = operation.scopeGroups.every(group => group.some(scope => scopes.includes(scope)));
        expect(listed, `${operation.method} ${operation.path} with ${scopes.join(", ")}`).toBe(granted);
      }
    }
  });

  it("publishes each tool's argument schema as a strict JSON Schema object", async () => {
    const response = await route.POST(post(rpc("tools/list")));
    const tools = (await response.json()).result.tools as Array<{ name: string; inputSchema: Record<string, unknown>; annotations: Record<string, unknown> }>;
    const run = tools.find((tool) => tool.name === "commands")!;
    expect(run.inputSchema).toMatchObject({ type: "object", required: ["action", "input"], additionalProperties: false,
      properties: { action: { enum: ["preview", "run", "result", "cancel"] }, input: { anyOf: expect.arrayContaining([expect.objectContaining({ title: "run", required: ["servers", "command"] })]) } } });
    expect(run.inputSchema).not.toHaveProperty("$schema");
    const validate = new Ajv().compile(run.inputSchema);
    expect(validate({ action: "result", input: { id: "request-1" } })).toBe(true);
    expect(validate({ action: "run", input: { id: "request-1" } })).toBe(false);
    expect(validate({ action: "preview", input: { servers: ["web"], command: "uptime", maxConcurrency: 2 } })).toBe(true);
    expect(validate({ action: "preview", input: { servers: ["web"], command: "uptime", waitSeconds: 3 } })).toBe(false);
    expect(validate({ action: "result", input: { servers: ["s1"], command: "date" } })).toBe(false);
    expect(validate({ action: "result", input: { id: "request-1", reason: "cancel" } })).toBe(false);
    expect(run.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.find((tool) => tool.name === "servers")!.annotations).toMatchObject({ readOnlyHint: true });
  });

  it("rejects invalid envelopes and ungranted actions before running a tool", async () => {
    presentToken(["server:read"]);
    for (const args of [{ action: "unknown" }, { action: "list", input: null }, { action: "list", page: 2 }, { action: "status" }]) {
      const response = await route.POST(post(rpc("tools/call", { name: "servers", arguments: args })));
      expect(await response.json()).toMatchObject({ error: { code: -32602 } });
    }
    const denied = await route.POST(post(rpc("tools/call", { name: "commands", arguments: { action: "run", input: { servers: ["s1"], command: "uptime" } } })));
    expect(await denied.json()).toMatchObject({ result: { isError: true } });
    expect(mocks.getServerInventory).not.toHaveBeenCalled();
  });

  it("lists only entitled operations and calls the selected local route with its own permission check", async () => {
    presentToken(["server:read"]);
    const api = async (action: string, input: unknown) => {
      const response = await route.POST(post(rpc("tools/call", { name: "api", arguments: { action, input } })));
      return (await response.json()).result;
    };
    const list = await api("list", { search: "/servers", details: true });
    const { operations } = JSON.parse(list.content[0].text);
    expect(operations).toContainEqual(expect.objectContaining({ path: "/api/servers", method: "GET", callable: true }));
    expect(operations).toContainEqual(expect.objectContaining({
      path: "/api/servers", inputHint: { query: expect.stringContaining("operatingSystem?") },
    }));
    expect(operations).toContainEqual(expect.objectContaining({
      path: "/api/servers/[id]", inputHint: { params: ["id"] }, action: { group: "servers", action: "status", freshness: "stored" },
    }));
    const byAction = await api("list", { search: "servers.status" });
    expect(JSON.parse(byAction.content[0].text).operations).toMatchObject([{ path: "/api/servers/[id]", method: "GET" }]);
    const missingGrant = await api("list", { search: "commands.preview" });
    expect(JSON.parse(missingGrant.content[0].text).operations).toEqual([]);
    expect(operations).not.toContainEqual(expect.objectContaining({ method: "POST" }));
    expect(operations).not.toContainEqual(expect.objectContaining({ path: "/api/servers/[id]/services/log" }));
    for (const input of [
      { method: "POST", path: "/api/mcp" }, { method: "POST", path: "/api/commands" },
      { method: "GET", path: "/api/servers/[id]" }, { method: "GET", path: "https://other.test/api/servers" },
    ]) {
      expect(await api("call", input)).toMatchObject({ isError: true });
    }
    mocks.getServerInventory.mockResolvedValue({ servers: [], stats: { matching: 0 }, query: { page: 1 }, pageSize: 12 });
    const invalid = await api("call", { method: "GET", path: "/api/servers", query: { page: 0 } });
    expect(invalid.isError).toBe(true);
    expect(JSON.parse(invalid.content[0].text)).toMatchObject({ status: 400 });
    expect(mocks.getServerInventory).not.toHaveBeenCalled();
    const result = await api("call", { method: "GET", path: "/api/servers", query: { query: "west" } });
    expect(JSON.parse(result.content[0].text)).toEqual({ status: 200, data: { servers: [], total: 0, page: 1, pageSize: 12 } });
    expect(mocks.getServerInventory).toHaveBeenCalledWith(expect.objectContaining({ permissions: ["server:read"] }), expect.objectContaining({ query: "west" }));
    const missing = await api("call", { method: "GET", path: "/api/servers/[id]", params: { id: "missing" } });
    expect(missing).toMatchObject({ isError: true });
    expect(JSON.parse(missing.content[0].text)).toMatchObject({ status: 404, data: { code: "NOT_FOUND" } });
    expect(mocks.getServerInventory).toHaveBeenLastCalledWith(expect.anything(), { serverId: "missing" });
  });

  it("narrows diagnosis to current evidence grants and refuses an invalid time window before looking up a server", async () => {
    presentToken(["server:read", "command:read", "deploy:read", "command:create"], ["server:read", "command:read", "command:create"]);
    const diagnose = async (hours: number) => {
      const args = { action: "diagnosis", input: { server: "s1", hours } };
      return (await route.POST(post(rpc("tools/call", { name: "servers", arguments: args })))).json();
    };
    expect((await diagnose(169)).error.code).toBe(-32602);
    expect(mocks.getServerInventory).not.toHaveBeenCalled();
    mocks.getServerInventory.mockResolvedValue({ servers: [{ id: "s1" }] });
    mocks.getServerDiagnosis.mockResolvedValue({ serverId: "s1", hours: 6, executions: [] });
    const response = await diagnose(6);
    expect(JSON.parse(response.result.content[0].text)).toEqual({ serverId: "s1", hours: 6, executions: [] });
    expect(mocks.getServerDiagnosis).toHaveBeenCalledWith(expect.objectContaining({
      currentTeamId: "team_1", permissions: ["server:read", "command:read"],
    }), "s1", 6);
  });

  it("passes only the matching review receipt through the real purge and mirror routes", async () => {
    const permissions = ["share:manage", "storage:read", "storage:write", "storage:delete"];
    presentToken(permissions, permissions);
    const api = async (input: unknown, action = "call") => {
      const response = await route.POST(post(rpc("tools/call", { name: "api", arguments: { action, input } })));
      const { result, error } = await response.json();
      if (error || result.isError) return { error: error?.code ?? result.content[0].text };
      return JSON.parse(result.content[0].text);
    };
    const path = "/api/share-links";
    const { operations } = await api({ search: path, method: "DELETE", details: true }, "list");
    expect(operations[0]?.inputHint.confirmation).toMatchObject({ kind: "purge", preview: { method: "GET" } });
    const preview = await api({ method: "GET", path, query: { previewPurge: "expired" } });
    const purge = { method: "DELETE", path, query: { purge: "expired" } };
    const confirmation = { kind: "purge", revision: preview.data.revision };
    expect(await api({ ...purge, headers: {} })).toEqual({ error: -32602 });
    expect(await api({ ...purge, confirmation: { ...confirmation, highLoss: true } })).toEqual({ error: -32602 });
    expect(await api({ ...purge, confirmation: { ...confirmation, revision: "invalid" } })).toEqual({ error: -32602 });
    expect(await api({ ...purge, query: { id: "single" }, confirmation })).toHaveProperty("error");
    expect(mocks.purge).not.toHaveBeenCalled();
    mocks.purge.mockResolvedValueOnce({ deleted: 3 });
    expect(await api({ ...purge, confirmation })).toEqual({ status: 200, data: { deleted: 3 } });
    expect(mocks.purge).toHaveBeenCalledWith(expect.anything(), "expired", { revision: "a".repeat(64), allCustomers: false });
    const mirror = { method: "POST", path: "/api/sync-jobs/[id]/run", params: { id: "mirror-job" } };
    const inspection = await api({ ...mirror, query: { preview: 1 } });
    const review = { kind: "mirror", revision: inspection.data.revision, highLoss: true };
    expect(await api({ ...mirror, confirmation })).toHaveProperty("error");
    expect(await api({ ...mirror, confirmation: review, query: { preview: 1 } })).toHaveProperty("error");
    expect(JSON.parse((await api(mirror)).error)).toMatchObject({ status: 409 });
    expect(mocks.claim).not.toHaveBeenCalled();
    mocks.claim.mockResolvedValueOnce({ runId: "receipt", started: Promise.resolve(), execute: async () => ({ status: "IDLE" }) });
    expect(await api({ ...mirror, confirmation: review })).toMatchObject({ status: 202, data: { runId: "receipt" } });
    expect(mocks.claim).toHaveBeenCalledWith("mirror-job", expect.objectContaining({ mirrorConsent: { revision: "b".repeat(64), highLoss: true } }));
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
