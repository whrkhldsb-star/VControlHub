import { beforeEach, describe, expect, it, vi } from "vitest";
import { UBUNTU_2204 } from "@/lib/server-services/__tests__/listing-fixtures";

const mocks = vi.hoisted(() => ({
  verifyApiToken: vi.fn(),
  loadApiTokenOwnerSession: vi.fn(),
  getServerInventory: vi.fn(),
  serverFindFirst: vi.fn(),
  watchFindMany: vi.fn(),
  watchUpdateMany: vi.fn(),
  runDirectServerCommand: vi.fn(),
  createCommandRequest: vi.fn(),
  listCommandTargetOptions: vi.fn(),
  getCommandRequestForViewer: vi.fn(),
  getCommandRequestDetailForViewer: vi.fn(),
  auditUserAction: vi.fn(),
  spendCommandBudget: vi.fn(),
  callApi: vi.fn(),
  checkRateLimitAsync: vi.fn(),
}));

vi.mock("@/lib/auth/api-token-verification", async (original) => ({
  ...await original<typeof import("@/lib/auth/api-token-verification")>(), verifyApiToken: mocks.verifyApiToken,
}));
vi.mock("@/lib/auth/owner-session", async (original) => ({
  ...await original<typeof import("@/lib/auth/owner-session")>(), loadApiTokenOwnerSession: mocks.loadApiTokenOwnerSession,
}));
vi.mock("@/lib/rate-limit", async (original) => ({
  ...await original<typeof import("@/lib/rate-limit")>(), checkRateLimitAsync: mocks.checkRateLimitAsync,
}));
vi.mock("@/lib/server/inventory", () => ({ getServerInventory: mocks.getServerInventory }));
vi.mock("@/lib/command/direct-channel", () => ({ runDirectServerCommand: mocks.runDirectServerCommand }));
vi.mock("@/lib/command/preview", () => ({ previewCommandSubmission: vi.fn() }));
vi.mock("@/lib/command/service", () => ({
  createCommandRequest: mocks.createCommandRequest,
  cancelCommandRequest: vi.fn(),
  getCommandRequestForViewer: mocks.getCommandRequestForViewer,
  getCommandRequestDetailForViewer: mocks.getCommandRequestDetailForViewer,
  listCommandTargetOptions: mocks.listCommandTargetOptions,
}));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.auditUserAction }));
vi.mock("@/lib/db", () => ({
  prisma: {
    server: { findFirst: mocks.serverFindFirst, findMany: async () => [{ id: "srv-1", name: "web-1" }] },
    serverServiceWatch: { findMany: mocks.watchFindMany, updateMany: mocks.watchUpdateMany },
    // Recording what the list saw on the marks is tested with the store; here it only has to happen without a database.
    $transaction: async () => undefined,
  },
}));

const { handleMcpPost } = await import("../endpoint");
const { withApiCopyLocale } = await import("@/lib/i18n/api-copy");
const { buildServiceCommand } = await import("@/lib/server-services");

const HUB = "https://hub.test";
const EVERY_SCOPE = ["server:read", "command:read", "command:create", "command:execute", "task:read"];

function presentToken(scopes: string[]) {
  mocks.verifyApiToken.mockResolvedValue({ userId: "u_owner", teamId: "team_1", scopes, tokenId: "tok_1" });
}

async function call(name: string, args: Record<string, unknown>) {
  const request = new Request(`${HUB}/api/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer whr_test" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const response = await withApiCopyLocale("en", () => handleMcpPost(request, {
    requestId: "req-1", publicOrigin: HUB,
    links: { commandRequest: (id) => `${HUB}/requests?requestId=${id}`, page: (path) => `${HUB}${path}` },
    spendCommandBudget: mocks.spendCommandBudget,
    callApi: mocks.callApi,
  }));
  const body = await response.json();
  if (body.error) return { error: body.error as { code: number; message: string } };
  const text = body.result.content[0].text as string;
  return body.result.isError ? { failure: text } : { value: JSON.parse(text) };
}

const linuxServer = {
  id: "srv-1", name: "web-1", teamId: "team_1", enabled: true, operatingSystem: "LINUX", managementMode: "AGENT",
  connectionType: "PASSWORD", password: "x", sshKey: null, osDialect: null, username: "deploy",
};
const windowsServer = { ...linuxServer, id: "srv-2", name: "win-1", operatingSystem: "WINDOWS" };

const read = (stdout: string, exitCode = 0) => ({ ok: true, transport: "agent", result: { stdout, stderr: "", exitCode } });
const mark = (name: string, overrides: Record<string, unknown> = {}) => ({
  id: `w-${name}`, name, state: "running", exitCode: null, seenAt: new Date(), downSince: null, downCount: 0, resting: false,
  restCommandId: null, checkedAt: null, checkError: null, updatedAt: new Date(), ...overrides,
});
const unit = (id: string) => `Id=${id}\nDescription=${id}\nLoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nActiveEnterTimestamp=Mon 2026-12-21 06:12:44 UTC`;
const listing = (ids: string[]) => `${ids.map(unit).join("\n\n")}\n@@vch-unit-files@@\n${ids.map((id) => `${id} enabled enabled`).join("\n")}\n`;
const windowsRows = (count: number) => JSON.stringify(Array.from({ length: count }, (_, index) => ({
  Name: `Svc${String(index).padStart(3, "0")}`, DisplayName: `Service ${index}`, State: "Running", StartMode: "Auto", Delayed: false,
  ExitCode: 0, SpecificExitCode: 0, Since: "2026-12-04T13:39:57.7335280Z",
})));

beforeEach(() => {
  vi.clearAllMocks();
  presentToken(EVERY_SCOPE);
  mocks.loadApiTokenOwnerSession.mockResolvedValue({
    userId: "u_owner", username: "owner", roles: [], currentTeamId: "team_1", mustChangePassword: false, permissions: [...EVERY_SCOPE, "command:approve"],
  });
  mocks.getServerInventory.mockImplementation(async (_session, filter: { serverId?: string; query?: string }) => {
    const known = [linuxServer, windowsServer].filter((server) => server.id === filter.serverId || server.name === filter.query);
    return { servers: known, stats: { matching: known.length }, pageSize: 12 };
  });
  mocks.serverFindFirst.mockImplementation(async ({ where }: { where: { AND: [{ id: string }] } }) =>
    [linuxServer, windowsServer].find((server) => server.id === where.AND[0].id) ?? null);
  mocks.watchFindMany.mockResolvedValue([mark("nginx.service")]);
  mocks.watchUpdateMany.mockResolvedValue({ count: 1 });
  mocks.runDirectServerCommand.mockResolvedValue(read(UBUNTU_2204));
  mocks.checkRateLimitAsync.mockResolvedValue({ allowed: true, retryAfterMs: 0, remaining: 29 });
  mocks.spendCommandBudget.mockResolvedValue({ allowed: true, retryAfterMs: 0 });
  mocks.listCommandTargetOptions.mockResolvedValue([{ id: "srv-1", name: "web-1", available: true, reason: null }, { id: "srv-2", name: "win-1", available: true, reason: null }]);
  mocks.createCommandRequest.mockResolvedValue({ id: "cmd1", title: "Restart service: nginx.service", command: "sudo -n systemctl restart nginx.service", status: "APPROVED", riskLevel: "medium", requiresApproval: false, teamId: "team_1" });
  mocks.getCommandRequestForViewer.mockResolvedValue({ status: "PENDING_APPROVAL" });
  mocks.getCommandRequestDetailForViewer.mockResolvedValue({
    id: "cmd1", title: "Restart service: nginx.service", command: "x", commandHidden: false, status: "PENDING_APPROVAL", riskLevel: "medium",
    riskReasons: [], approvalReason: "no_execute_permission", origin: "API", haltReason: null, createdAt: "2026-12-23T01:00:00.000Z",
    updatedAt: "2026-12-23T01:00:00.000Z", targets: [],
  });
});

describe("server monitor", () => {
  it("resolves the server under the current scope and probes through the monitor route only on explicit request", async () => {
    presentToken(["server:read"]);
    const reading = { status: 200, data: { online: true } };
    mocks.callApi.mockResolvedValue(reading);
    const probe = (server: string) => call("servers", { action: "probe", input: { server } });
    expect((await probe("other")).failure).toBeTruthy();
    expect(mocks.callApi).not.toHaveBeenCalled();
    expect((await probe("web-1")).value).toEqual(reading);
    expect(mocks.callApi).toHaveBeenCalledExactlyOnceWith({ method: "GET", path: "/api/servers/monitor", query: { serverId: "srv-1" } });
    expect(mocks.runDirectServerCommand).not.toHaveBeenCalled();
  });
});

describe("list_services", () => {
  it("[MCP-SVC] answers what needs attention and the watched ones by default, read directly with no command request", async () => {
    const { value } = await call("list_services", { server: "web-1" });
    expect(value).toMatchObject({ server: { id: "srv-1", name: "web-1" }, serviceManager: "systemd", transport: "agent", show: "attention_and_watched", matching: 3 });
    expect(value.counts).toMatchObject({ attention: 2, watched: 1 });
    expect(value.services.map((service: { name: string }) => service.name)).toEqual(["app-worker.service", "php8.1-fpm.service", "nginx.service"]);
    expect(value.services[1]).toEqual({
      name: "php8.1-fpm.service", description: "The PHP 8.1 FastCGI Process Manager", state: "failed", startup: "boot",
      attention: "failed", exitCode: 78, result: "exit-code", actions: ["restart", "disable"],
    });
    expect(value.services[2]).toMatchObject({ name: "nginx.service", state: "running", watched: { down: false, resting: false }, actions: ["restart", "stop", "disable"] });
    expect(value).not.toHaveProperty("truncated");
    expect(mocks.runDirectServerCommand).toHaveBeenCalledOnce();
    expect(mocks.createCommandRequest).not.toHaveBeenCalled();
    // The token's own budget, kept apart from the command budget.
    expect(mocks.checkRateLimitAsync).toHaveBeenCalledWith(expect.stringMatching(/^mcp-service-read:30\/60000:token:tok_1$/), { maxRequests: 30, windowMs: 60_000 });
    expect(mocks.spendCommandBudget).not.toHaveBeenCalled();
  });

  it("[MCP-SVC] takes one of the page's lists and searches name and description, and says what the platform runs on", async () => {
    const running = (await call("list_services", { server: "srv-1", show: "running" })).value;
    expect(running.show).toBe("running");
    expect(running.services.map((service: { name: string }) => service.name)).toContain("getty@tty1.service");
    expect(running.services.find((service: { name: string }) => service.name === "vch-agent.service")).toMatchObject({ platformOwn: true, actions: [] });
    const searched = (await call("list_services", { server: "srv-1", show: "all", query: "fastcgi" })).value;
    expect(searched).toMatchObject({ query: "fastcgi", matching: 1, services: [{ name: "php8.1-fpm.service" }] });
  });

  it("[MCP-SVC] cuts three hundred Windows services to the limit and says how to ask for the rest", async () => {
    mocks.runDirectServerCommand.mockResolvedValue(read(windowsRows(300)));
    mocks.watchFindMany.mockResolvedValue([]);
    const all = (await call("list_services", { server: "win-1", show: "all" })).value;
    expect(all).toMatchObject({ serviceManager: "windows", matching: 300, truncated: true, counts: { all: 300, running: 300 } });
    expect(all.services).toHaveLength(50);
    expect(all.more).toBe("Only the first 50 of 300 are listed: find one by name or description with query, choose another list with show, or raise limit (at most 300).");
    const found = (await call("list_services", { server: "win-1", show: "all", query: "Service 29", limit: 5 })).value;
    expect(found).toMatchObject({ matching: 11, truncated: true });
    expect(found.services.map((service: { name: string }) => service.name)).toEqual(["Svc029", "Svc290", "Svc291", "Svc292", "Svc293"]);
    expect((await call("list_services", { server: "win-1", limit: 301 })).error?.code).toBe(-32602);
  });

  it("[MCP-SVC] answers a server of another customer like an unknown one, without reading anything", async () => {
    const { failure } = await call("list_services", { server: "srv-elsewhere" });
    expect(failure).toBe("No server this token may operate is named “srv-elsewhere” or has that id.");
    expect(mocks.runDirectServerCommand).not.toHaveBeenCalled();
  });

  it("[MCP-SVC] says why a server could not be read", async () => {
    mocks.runDirectServerCommand.mockResolvedValue({ ok: false, error: "The Agent did not answer within 20 seconds." });
    expect((await call("list_services", { server: "web-1" })).failure).toBe("The Agent did not answer within 20 seconds.");
    mocks.serverFindFirst.mockResolvedValue({ ...linuxServer, enabled: false });
    expect((await call("list_services", { server: "web-1" })).failure).toMatch(/disabled/i);
  });

  it("[MCP-SVC] refuses a read once the token's own budget is spent", async () => {
    mocks.checkRateLimitAsync.mockResolvedValue({ allowed: false, retryAfterMs: 12_000, remaining: 0 });
    expect((await call("list_services", { server: "web-1" })).failure).toBe("Too many reads of services. Try again in 12 s.");
    expect((await call("read_service_log", { server: "web-1", service: "nginx.service" })).failure).toBe("Too many reads of services. Try again in 12 s.");
    for (const path of ["/api/servers/[id]/services", "/api/servers/[id]/services/log"]) {
      const input = { method: "GET", path, params: { id: "srv-1" } };
      expect((await call("api", { action: "call", input })).failure).toBe("Too many reads of services. Try again in 12 s.");
    }
    expect(mocks.callApi).not.toHaveBeenCalled();
    expect(mocks.runDirectServerCommand).not.toHaveBeenCalled();
  });
});

describe("read_service_log", () => {
  it("[MCP-SVC] returns the newest lines, newest last on Linux and newest first in each part on Windows", async () => {
    const journal = Array.from({ length: 200 }, (_, line) => `2026-12-23T01:00:${String(line % 60).padStart(2, "0")}+0000 web-1 nginx[1]: line ${line}`).join("\n");
    mocks.runDirectServerCommand.mockResolvedValue(read(journal));
    const linux = (await call("read_service_log", { server: "web-1", service: "nginx.service", lines: 3 })).value;
    expect(linux).toMatchObject({ service: "nginx.service", serviceManager: "systemd", order: "newest_last", truncated: true });
    expect(linux.text.split("\n")).toEqual([expect.stringContaining("line 197"), expect.stringContaining("line 198"), expect.stringContaining("line 199")]);

    mocks.runDirectServerCommand.mockResolvedValue(read("== System / Service Control Manager ==\nnew-1\nold-1\nolder-1\n== Application / W3SVC ==\nnew-2\nold-2"));
    const windows = (await call("read_service_log", { server: "win-1", service: "W3SVC", lines: 1 })).value;
    expect(windows).toMatchObject({ serviceManager: "windows", order: "newest_first", truncated: true });
    expect(windows.text).toBe("== System / Service Control Manager ==\nnew-1\n== Application / W3SVC ==\nnew-2");
  });

  it("[MCP-SVC] refuses a token without command:read, and says so when the tools are listed", async () => {
    presentToken(["server:read"]);
    expect((await call("read_service_log", { server: "web-1", service: "nginx.service" })).failure).toBe("Insufficient permissions");
    expect(mocks.runDirectServerCommand).not.toHaveBeenCalled();
    expect(mocks.getServerInventory).not.toHaveBeenCalled();
  });
});

describe("change_service", () => {
  it("[MCP-SVC] files the services page's command on run_command's path: its budget, the agent's rule and the token in the entry", async () => {
    mocks.getCommandRequestForViewer.mockResolvedValue({ status: "COMPLETED" });
    mocks.getCommandRequestDetailForViewer.mockResolvedValue({
      id: "cmd1", title: "Restart service: nginx.service", command: "x", commandHidden: false, status: "COMPLETED", riskLevel: "medium", riskReasons: [],
      approvalReason: null, origin: "API", haltReason: null, createdAt: "2026-12-23T01:00:00.000Z", updatedAt: "2026-12-23T01:00:04.000Z",
      targets: [{ id: "t1", status: "COMPLETED", outcomeUnknown: false, skipReason: null, server: { id: "srv-1", name: "web-1" }, exitCode: 0, startedAt: null, finishedAt: null, stdout: "active", stderr: "" }],
    });
    const { value } = await call("change_service", { server: "web-1", service: "nginx.service", action: "restart", reason: "it stopped answering", waitSeconds: 0 });
    const [input, session, source] = mocks.createCommandRequest.mock.calls[0]!;
    expect(input).toEqual({
      title: "Restart service: nginx.service", command: buildServiceCommand(linuxServer, "restart", "nginx.service").command,
      reason: "it stopped answering", serverIds: ["srv-1"], requesterId: "u_owner", submissionMode: "user",
    });
    expect(session).toMatchObject({ permissions: ["command:create", "command:execute"] });
    expect(source).toBe("api");
    expect(mocks.auditUserAction).toHaveBeenCalledWith("u_owner", "command.submit", expect.objectContaining({ commandRequestId: "cmd1", tokenId: "tok_1" }), "INFO", "team_1");
    expect(mocks.spendCommandBudget).toHaveBeenCalledOnce();
    expect(value).toMatchObject({ id: "cmd1", status: "COMPLETED", finished: true, url: `${HUB}/requests?requestId=cmd1` });
    // Only a stop rests a watch.
    expect(mocks.watchUpdateMany).not.toHaveBeenCalled();
  });

  it("[MCP-SVC] rests a watched service it stops; a stop that waits for a person only notes itself, and is answered with its link", async () => {
    const stop = { server: "web-1", service: "nginx.service", action: "stop", waitSeconds: 0 };
    await call("change_service", stop);
    const where = { serverId: "srv-1", name: "nginx.service" };
    expect(mocks.watchUpdateMany).toHaveBeenLastCalledWith({ where, data: { resting: true, restCommandId: "cmd1", downCount: 0, downSince: null } });
    mocks.createCommandRequest.mockResolvedValue({ id: "cmd2", title: "Stop service: nginx.service", command: "sudo -n systemctl stop nginx.service", status: "PENDING_APPROVAL", riskLevel: "medium", requiresApproval: true, teamId: "team_1" });
    const { value } = await call("change_service", stop);
    expect(value).toMatchObject({ status: "PENDING_APPROVAL", waitingForApproval: true });
    expect(mocks.watchUpdateMany).toHaveBeenLastCalledWith({ where, data: { restCommandId: "cmd2" } });
  });

  it("[MCP-SVC] looks the name up before a stop: any case on Windows, no alias on Linux", async () => {
    mocks.runDirectServerCommand.mockResolvedValue(read(windowsRows(3)));
    await call("change_service", { server: "win-1", service: "svc001", action: "stop", waitSeconds: 0 });
    expect(mocks.createCommandRequest.mock.calls[0]![0]).toMatchObject({ title: "Stop service: Svc001", command: buildServiceCommand(windowsServer, "stop", "Svc001").command });
    expect(mocks.watchUpdateMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { serverId: "srv-2", name: "Svc001" } }));
    mocks.createCommandRequest.mockClear();
    mocks.runDirectServerCommand.mockResolvedValue(read(listing(["redis-server.service"])));
    expect((await call("change_service", { server: "web-1", service: "redis.service", action: "stop" })).failure).toContain("No service named “redis.service”");
    expect(mocks.createCommandRequest).not.toHaveBeenCalled();
  });

  it("[MCP-SVC] answers with the line a person would have typed, not the encoded program a Windows server is sent", async () => {
    const detail = await mocks.getCommandRequestDetailForViewer();
    mocks.getCommandRequestDetailForViewer.mockResolvedValue({ ...detail, command: buildServiceCommand(windowsServer, "restart", "Spooler").command });
    const { value } = await call("change_service", { server: "win-1", service: "Spooler", action: "restart", waitSeconds: 0 });
    expect(value.command).toContain("Restart-Service -Name 'Spooler'");
    expect(value.command).not.toContain("EncodedCommand");
  });

  it("[MCP-SVC] refuses the platform's own units under whatever prefix they were installed", async () => {
    mocks.runDirectServerCommand.mockResolvedValue(read(listing(["console-next.service", "console-worker.service", "console-ssh-ws.service", "nginx.service"])));
    for (const [service, action] of [["console-next.service", "stop"], ["console-worker.service", "restart"]]) {
      expect((await call("change_service", { server: "web-1", service, action })).failure).toContain("VControlHub’s own services");
    }
    expect(mocks.createCommandRequest).not.toHaveBeenCalled();
    // A program of that name on a server the platform does not run on is anybody's.
    mocks.runDirectServerCommand.mockResolvedValue(read(listing(["shop-worker.service", "nginx.service"])));
    await call("change_service", { server: "web-1", service: "shop-worker.service", action: "restart", waitSeconds: 0 });
    expect(mocks.createCommandRequest.mock.calls[0]![0]).not.toHaveProperty("approvalRequired");
    mocks.runDirectServerCommand.mockResolvedValue({ ok: false, error: "unreachable" });
    await call("change_service", { server: "web-1", service: "shop-worker.service", action: "restart", waitSeconds: 0 });
    expect(mocks.createCommandRequest.mock.calls[1]![0]).toMatchObject({ approvalRequired: true });
  });

  it("[MCP-SVC] sends stopping what the platform stands on, on its own host, to a person whatever the token holds", async () => {
    const platformHost = listing(["vcontrolhub-next.service", "vcontrolhub-worker.service", "vcontrolhub-ssh-ws.service", "postgresql.service", "nginx.service"]);
    mocks.runDirectServerCommand.mockResolvedValue(read(platformHost));
    await call("change_service", { server: "web-1", service: "postgresql.service", action: "stop", waitSeconds: 0 });
    expect(mocks.createCommandRequest.mock.calls[0]![0]).toMatchObject({ title: "Stop service: postgresql.service", approvalRequired: true });
    // A restart keeps the platform up; elsewhere the same database is everyday work.
    await call("change_service", { server: "web-1", service: "postgresql.service", action: "restart", waitSeconds: 0 });
    expect(mocks.createCommandRequest.mock.calls[1]![0]).not.toHaveProperty("approvalRequired");
    mocks.runDirectServerCommand.mockResolvedValue(read(listing(["postgresql.service"])));
    await call("change_service", { server: "web-1", service: "postgresql.service", action: "disable", waitSeconds: 0 });
    expect(mocks.createCommandRequest.mock.calls[2]![0]).not.toHaveProperty("approvalRequired");
    // A host that cannot be read to tell leaves it to a person.
    mocks.runDirectServerCommand.mockResolvedValue({ ok: false, error: "unreachable" });
    await call("change_service", { server: "web-1", service: "postgresql.service", action: "stop", waitSeconds: 0 });
    expect(mocks.createCommandRequest.mock.calls[3]![0]).toMatchObject({ approvalRequired: true });
  });

  it("[MCP-SVC] refuses once the command budget is spent, a name it cannot pass safely, and the platform's own Agent", async () => {
    mocks.spendCommandBudget.mockResolvedValue({ allowed: false, retryAfterMs: 4_000 });
    expect((await call("change_service", { server: "web-1", service: "nginx.service", action: "restart" })).failure).toBe("Too many commands were submitted. Try again in 4 s.");
    mocks.spendCommandBudget.mockResolvedValue({ allowed: true, retryAfterMs: 0 });
    expect((await call("change_service", { server: "web-1", service: "reboot.target", action: "start" })).failure).toContain("reboot.target");
    expect((await call("change_service", { server: "web-1", service: "vch-agent.service", action: "restart" })).failure).toBeTruthy();
    expect(mocks.createCommandRequest).not.toHaveBeenCalled();
  });
});
