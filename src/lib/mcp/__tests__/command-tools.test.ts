import { beforeEach, describe, expect, it, vi } from "vitest";
import { ValidationError } from "@/lib/errors";

const mocks = vi.hoisted(() => ({
  verifyApiToken: vi.fn(),
  loadApiTokenOwnerSession: vi.fn(),
  createCommandRequest: vi.fn(),
  previewCommandSubmission: vi.fn(),
  cancelCommandRequest: vi.fn(),
  getCommandRequestForViewer: vi.fn(),
  getCommandRequestDetailForViewer: vi.fn(),
  listCommandTargetOptions: vi.fn(),
  auditUserAction: vi.fn(),
  listOperationTaskResult: vi.fn(),
  spendCommandBudget: vi.fn(),
}));

vi.mock("@/lib/auth/api-token-verification", async (original) => ({
  ...await original<typeof import("@/lib/auth/api-token-verification")>(), verifyApiToken: mocks.verifyApiToken,
}));
vi.mock("@/lib/auth/owner-session", async (original) => ({
  ...await original<typeof import("@/lib/auth/owner-session")>(), loadApiTokenOwnerSession: mocks.loadApiTokenOwnerSession,
}));
vi.mock("@/lib/command/service", () => ({
  createCommandRequest: mocks.createCommandRequest,
  cancelCommandRequest: mocks.cancelCommandRequest,
  getCommandRequestForViewer: mocks.getCommandRequestForViewer,
  getCommandRequestDetailForViewer: mocks.getCommandRequestDetailForViewer,
  listCommandTargetOptions: mocks.listCommandTargetOptions,
}));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.auditUserAction }));
vi.mock("@/lib/command/preview", () => ({ previewCommandSubmission: mocks.previewCommandSubmission }));
vi.mock("@/lib/operation-task/service", () => ({ listOperationTaskResult: mocks.listOperationTaskResult }));
vi.mock("@/lib/server/inventory", () => ({ getServerInventory: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { server: { findMany: async () => [{ id: "s1", name: "web-1" }] } } }));

const { handleMcpPost } = await import("../endpoint");
const { withApiCopyLocale } = await import("@/lib/i18n/api-copy");

const HUB = "https://hub.test";
const MCP_SCOPES = ["server:read", "command:read", "command:create", "task:read"];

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
    requestId: "req-1",
    publicOrigin: HUB,
    links: { commandRequest: (id) => `${HUB}/requests?requestId=${id}`, page: (path) => `${HUB}${path}` },
    spendCommandBudget: mocks.spendCommandBudget,
  }));
  const body = await response.json();
  if (body.error) return { error: body.error as { code: number; message: string } };
  const text = body.result.content[0].text as string;
  return body.result.isError ? { failure: text } : { value: JSON.parse(text) };
}

const target = (overrides: Record<string, unknown> = {}) => ({ id: "s1", name: "web-1", host: "203.0.113.10", operatingSystem: "LINUX", available: true, reason: null, ...overrides });

function detail(overrides: Record<string, unknown> = {}) {
  return {
    id: "cmd1", title: "Command from an AI agent (MCP)", command: "uptime", commandHidden: false, status: "COMPLETED", riskLevel: "low",
    riskReasons: [], approvalReason: null, origin: "API", haltReason: null, createdAt: "2026-12-21T01:00:00.000Z", updatedAt: "2026-12-21T01:00:02.000Z",
    targets: [{
      id: "t1", status: "COMPLETED", outcomeUnknown: false, skipReason: null, server: { id: "s1", name: "web-1" }, exitCode: 0,
      startedAt: "2026-12-21T01:00:01.000Z", finishedAt: "2026-12-21T01:00:02.000Z", stdout: "up 3 days", stderr: "", stdoutTruncated: true, stderrTruncated: false,
    }],
    ...overrides,
  };
}

describe("MCP command tools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    presentToken([...MCP_SCOPES, "command:execute"]);
    mocks.loadApiTokenOwnerSession.mockResolvedValue({
      userId: "u_owner", username: "owner", roles: [], currentTeamId: "team_1", mustChangePassword: false,
      permissions: [...MCP_SCOPES, "command:execute", "command:approve"],
    });
    mocks.spendCommandBudget.mockResolvedValue({ allowed: true, retryAfterMs: 0 });
    mocks.listCommandTargetOptions.mockResolvedValue([target()]);
    mocks.createCommandRequest.mockResolvedValue({ id: "cmd1", title: "Command from an AI agent (MCP)", command: "uptime", status: "APPROVED", riskLevel: "low", requiresApproval: false });
    mocks.getCommandRequestForViewer.mockResolvedValue({ status: "COMPLETED" });
    mocks.getCommandRequestDetailForViewer.mockResolvedValue(detail());
  });

  it("uses the same target order and rollout limits for preview and run without spending a submission on preview", async () => {
    mocks.listCommandTargetOptions.mockResolvedValue([target(), target({ id: "s2", name: "web-2" })]);
    mocks.previewCommandSubmission.mockResolvedValue({ requiresApproval: true });
    const plan = { command: "uptime", approvalRequired: true, canaryFirst: true, maxConcurrency: 2, stopOnFailure: true };
    const input = { ...plan, servers: ["web-2", "web-1"] };
    const expected = { ...plan, serverIds: ["s2", "s1"] };
    const preview = await call("commands", { action: "preview", input });
    expect(preview.value).toEqual({ requiresApproval: true });
    expect(mocks.previewCommandSubmission).toHaveBeenCalledWith(expected, expect.objectContaining({
      permissions: ["command:create", "command:execute", "server:read"],
    }));
    for (const action of ["preview", "run"]) {
      const invalid = await call("commands", { action, input: { ...input, maxConcurrency: 6 } });
      expect(invalid.error?.code).toBe(-32602);
    }
    expect(mocks.createCommandRequest).not.toHaveBeenCalled();
    expect(mocks.spendCommandBudget).not.toHaveBeenCalled();
    await call("commands", { action: "run", input: { ...input, waitSeconds: 0 } });
    expect(mocks.createCommandRequest.mock.calls[0]![0]).toMatchObject(expected);
    expect(mocks.spendCommandBudget).toHaveBeenCalledTimes(1);
  });

  it("files run_command through the website's path: its schema, the API origin, the token's narrowed session and the submit audit entry", async () => {
    const result = await call("run_command", { servers: ["web-1"], command: "uptime", reason: "health check", waitSeconds: 0 });
    const [input, session, source] = mocks.createCommandRequest.mock.calls[0]!;
    expect(input).toEqual({
      title: "Command from an AI agent (MCP)", command: "uptime", reason: "health check", serverIds: ["s1"],
      requesterId: "u_owner", submissionMode: "user",
    });
    // What POST /api/commands grants a token: command:create, plus command:execute when held. Nothing else.
    expect(session).toMatchObject({ userId: "u_owner", currentTeamId: "team_1", roles: [], permissions: ["command:create", "command:execute"] });
    expect(source).toBe("api");
    expect(mocks.auditUserAction).toHaveBeenCalledWith("u_owner", "command.submit", {
      commandRequestId: "cmd1", title: "Command from an AI agent (MCP)", status: "APPROVED", riskLevel: "low", serverNames: ["web-1"],
      command: "uptime", targetCount: 1, requiresApproval: false, submissionMode: "user", tokenId: "tok_1",
    }, "INFO", "team_1");
    expect(mocks.spendCommandBudget).toHaveBeenCalledOnce();
    expect(result.value).toMatchObject({ id: "cmd1", status: "COMPLETED", finished: true, url: `${HUB}/requests?requestId=cmd1` });
    expect(result.value.targets[0]).toMatchObject({ server: "web-1", exitCode: 0, stdout: "up 3 days", stdoutTruncated: true });
    expect(result.value.targets[0]).not.toHaveProperty("stderrTruncated");
  });

  it("passes a session without command:execute when the token lacks it, so the service files the command for approval", async () => {
    presentToken(MCP_SCOPES);
    mocks.createCommandRequest.mockResolvedValue({ id: "cmd2", title: "t", command: "rm -rf /tmp/x", status: "PENDING_APPROVAL", riskLevel: "high", requiresApproval: true });
    mocks.getCommandRequestForViewer.mockResolvedValue({ status: "PENDING_APPROVAL" });
    mocks.getCommandRequestDetailForViewer.mockResolvedValue(detail({ id: "cmd2", status: "PENDING_APPROVAL", approvalReason: "no_execute_permission", targets: [] }));
    const result = await call("run_command", { servers: ["s1"], command: "rm -rf /tmp/x", waitSeconds: 60 });
    expect(mocks.createCommandRequest.mock.calls[0]![1].permissions).toEqual(["command:create"]);
    // A request that waits for a person is returned at once, not held for the whole wait.
    expect(mocks.getCommandRequestForViewer).toHaveBeenCalledTimes(1);
    expect(result.value).toMatchObject({ id: "cmd2", waitingForApproval: true, finished: false, approvalReason: "no_execute_permission" });
  });

  it("resolves an exact name before a case-insensitive one, and refuses an ambiguous, unknown or unreachable target before filing", async () => {
    mocks.listCommandTargetOptions.mockResolvedValue([target(), target({ id: "s2", name: "Web-1" }), target({ id: "s3", name: "db" }), target({ id: "s4", name: "DB" }),
      target({ id: "s5", name: "win-1", available: false, reason: "windows-agent-offline" })]);
    await call("run_command", { servers: ["Web-1", "web-1", "s3"], command: "uptime", waitSeconds: 0 });
    expect(mocks.createCommandRequest.mock.calls[0]![0].serverIds).toEqual(["s2", "s1", "s3"]);
    mocks.createCommandRequest.mockClear();
    expect((await call("run_command", { servers: ["Db"], command: "uptime" })).failure).toMatch(/2 servers share the name “Db”.*s3, s4/);
    expect((await call("run_command", { servers: ["nope"], command: "uptime" })).failure).toContain("No server this token may operate is named “nope”");
    expect((await call("run_command", { servers: ["win-1"], command: "dir" })).failure).toBe("win-1 cannot run commands now: its Windows Agent is offline.");
    expect(mocks.createCommandRequest).not.toHaveBeenCalled();
  });

  it("lets the command service recover a keyed receipt after a target goes offline, without auditing it twice", async () => {
    mocks.listCommandTargetOptions.mockResolvedValue([target({ available: false, reason: "recently-offline" })]);
    mocks.createCommandRequest.mockResolvedValueOnce({ id: "cmd1", replayed: true, status: "COMPLETED", riskLevel: "low" });
    const input = { servers: ["web-1"], command: "uptime", idempotencyKey: "inspect", waitSeconds: 0 };
    const result = await call("commands", { action: "run", input });
    expect(mocks.createCommandRequest.mock.calls[0]![0]).toMatchObject({ serverIds: ["s1"], idempotencyKey: "inspect" });
    expect(result.value).toMatchObject({ id: "cmd1", status: "COMPLETED", finished: true, replayed: true });
    expect(mocks.auditUserAction).not.toHaveBeenCalled();
  });

  it("gives a token that may not read results only the receipt", async () => {
    presentToken(["command:create"]);
    const result = await call("run_command", { servers: ["s1"], command: "uptime" });
    // Without server:read the picker is closed to the token: the id goes to the service, which checks it.
    expect(mocks.listCommandTargetOptions).not.toHaveBeenCalled();
    expect(mocks.createCommandRequest.mock.calls[0]![0].serverIds).toEqual(["s1"]);
    expect(mocks.getCommandRequestForViewer).not.toHaveBeenCalled();
    expect(result.value).toEqual({ id: "cmd1", status: "APPROVED", waitingForApproval: false, finished: false, riskLevel: "low", url: `${HUB}/requests?requestId=cmd1`, resultHidden: true });
  });

  it("spends the website's command budget first and refuses with the time to wait when it is used up", async () => {
    mocks.spendCommandBudget.mockResolvedValue({ allowed: false, retryAfterMs: 12_300 });
    expect((await call("run_command", { servers: ["s1"], command: "uptime" })).failure).toBe("Too many commands were submitted. Try again in 13 s.");
    expect((await call("cancel_command", { id: "cmd1" })).failure).toContain("13 s");
    expect(mocks.createCommandRequest).not.toHaveBeenCalled();
    expect(mocks.cancelCommandRequest).not.toHaveBeenCalled();
  });

  it("reports a service refusal as an isError result with its sentence, and an unexpected failure only by request id", async () => {
    mocks.createCommandRequest.mockRejectedValueOnce(new ValidationError("Some target VPS are disabled"));
    expect(await call("run_command", { servers: ["s1"], command: "uptime" })).toEqual({ failure: "Some target VPS are disabled" });
    mocks.createCommandRequest.mockRejectedValueOnce(new Error("connection terminated: password=hunter2"));
    const unexpected = await call("run_command", { servers: ["s1"], command: "uptime" });
    expect(unexpected.failure).toBe("run_command failed unexpectedly. The hub's log has the details (request req-1).");
  });

  it("answers an unknown tool and invalid arguments with invalid params, and a tool the token may not use with an isError result", async () => {
    expect((await call("drop_database", {})).error?.code).toBe(-32602);
    for (const args of [{ command: "uptime" }, { servers: [], command: "uptime" }, { servers: ["s1"], command: "   " }, { servers: ["s1"], command: "uptime", waitSeconds: 61 }, { servers: ["s1"], command: "uptime", sudo: true }]) {
      const answer = await call("run_command", args);
      expect(answer.error?.code).toBe(-32602);
    }
    presentToken(["server:read", "command:read"]);
    expect((await call("run_command", { servers: ["s1"], command: "uptime" })).failure).toBe("This token cannot use run_command: it needs one of these scopes: command:create.");
    expect(mocks.createCommandRequest).not.toHaveBeenCalled();
  });

  it("reads a request with the agent's output limits, with what GET /api/commands/[id] grants a token", async () => {
    const result = await call("get_command_result", { id: "cmd1" });
    const [session, id, limits] = mocks.getCommandRequestDetailForViewer.mock.calls[0]!;
    // The token holds no command:approve scope, so the optional grant is not there.
    expect(session.permissions).toEqual(["command:read", "server:read"]);
    expect([id, limits]).toEqual(["cmd1", { stdout: 16_384, stderr: 8_192 }]);
    expect(result.value).toMatchObject({ id: "cmd1", command: "uptime", targets: [{ stdout: "up 3 days", stdoutTruncated: true }] });
    mocks.getCommandRequestForViewer.mockResolvedValue(null);
    expect((await call("get_command_result", { id: "elsewhere" })).failure).toBeTruthy();
  });

  it("waits for a running request to settle within waitSeconds", async () => {
    mocks.getCommandRequestForViewer.mockResolvedValueOnce({ status: "RUNNING" }).mockResolvedValue({ status: "COMPLETED" });
    const result = await call("get_command_result", { id: "cmd1", waitSeconds: 5 });
    expect(mocks.getCommandRequestForViewer).toHaveBeenCalledTimes(2);
    expect(result.value.status).toBe("COMPLETED");
  });

  it("cancels through cancelCommandRequest with the operator's session and audits it with the token", async () => {
    mocks.cancelCommandRequest.mockResolvedValue({ id: "cmd1", status: "CANCELLING" });
    const result = await call("cancel_command", { id: "cmd1", reason: "wrong server" });
    expect(mocks.cancelCommandRequest).toHaveBeenCalledWith({
      commandRequestId: "cmd1", actorId: "u_owner", reason: "wrong server",
      session: expect.objectContaining({ permissions: ["command:execute", "command:create"] }),
    });
    expect(mocks.auditUserAction).toHaveBeenCalledWith("u_owner", "command.cancel", { commandRequestId: "cmd1", status: "CANCELLING", tokenId: "tok_1" }, undefined, "team_1");
    expect(result.value).toEqual({ id: "cmd1", status: "CANCELLING", url: `${HUB}/requests?requestId=cmd1` });
  });

  it("lists the task centre's newest tasks with links into the website", async () => {
    mocks.listOperationTaskResult.mockResolvedValue({
      counts: { all: 1, running: 0, awaitingApproval: 0, failed: 1, rejected: 0 },
      tasks: [{ id: "command:cmd1", source: "command", sourceId: "cmd1", taskType: null, title: "Restart", status: "failed", rawStatus: "FAILED",
        commandRequestId: "cmd1", createdAt: "2026-12-21T01:00:00.000Z", updatedAt: "2026-12-21T01:01:00.000Z", href: "/requests?requestId=cmd1",
        targetEvidence: [{ id: "t1", label: "web-1", executionChannel: "AGENT", fallbackReason: null, outcomeUnknown: false, succeededAt: null }] }],
    });
    const result = await call("list_recent_tasks", { limit: 5, status: "failed" });
    expect(mocks.listOperationTaskResult).toHaveBeenCalledWith({ limit: 5, sort: "recent", status: "failed" }, expect.objectContaining({ userId: "u_owner" }));
    expect(result.value.tasks[0]).toEqual({
      id: "command:cmd1", kind: "command", source: "command", title: "Restart", status: "failed", rawStatus: "FAILED", servers: ["web-1"],
      commandRequestId: "cmd1", progress: null, createdAt: "2026-12-21T01:00:00.000Z", updatedAt: "2026-12-21T01:01:00.000Z",
      url: `${HUB}/requests?requestId=cmd1`,
    });
  });
});
