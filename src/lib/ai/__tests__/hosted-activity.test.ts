import { beforeEach, describe, expect, it, vi } from "vitest";
import { serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { actionDisclosure, type ServerDisclosureGrants } from "../hosted-disclosure";
import { offeredTools } from "../hosted-helpers";
import { createHostedAction, executeSafeAction, parseToolCall } from "../hosted-service";
import { publicHostedParams } from "../hosted-snapshot";

const mocks = vi.hoisted(() => ({
  tasks: vi.fn(), command: vi.fn(), create: vi.fn(), inventory: vi.fn(), metrics: vi.fn(), servers: vi.fn(), diagnosis: vi.fn(),
}));
vi.mock("@/lib/db", () => ({
  prisma: { server: { findMany: mocks.inventory }, serverMetricLatest: { findMany: mocks.metrics }, serverServiceWatch: { findMany: async () => [] } },
}));
vi.mock("@/lib/server/inventory", () => ({ getServerInventory: mocks.servers }));
vi.mock("@/lib/server/diagnosis", () => ({ getServerDiagnosis: mocks.diagnosis }));
vi.mock("@/lib/operation-task/service", () => ({ listOperationTaskResult: mocks.tasks }));
vi.mock("@/lib/command/service", () => ({ getCommandRequestDetailForViewer: mocks.command }));
vi.mock("../hosted-action-mode", () => ({
  withHostedActionMode: (_id: string, _type: string, write: (db: unknown) => unknown) =>
    write({ aiHostedAction: { create: mocks.create } }),
}));

const session: TeamSession = {
  userId: "u1", currentTeamId: "team-a", roles: [],
  permissions: ["ai:chat", "task:read", "command:read", "server:read", "command:approve", "deploy:read"],
};
const servers = new Map([["s1", "team-a"]]);
const grants: ServerDisclosureGrants = { read: servers, connect: servers };
const parse = (name: string, args: unknown) =>
  parseToolCall({ id: "call", type: "function", function: { name, arguments: JSON.stringify(args) } });

async function read(name: string, args: unknown, viewer = session) {
  const call = parse(name, args)!;
  const action = await createHostedAction({ ...call, conversationId: "c", messageId: "m", userId: viewer.userId, session: viewer });
  const params = JSON.parse(action.params);
  const response = await executeSafeAction({ ...action, params }, { session: viewer, locale: "en" });
  expect(publicHostedParams(params)).toEqual(call.args);
  return { response, card: { ...action, result: JSON.stringify(response.data) } };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.create.mockImplementation(async ({ data }) => ({ ...data, id: "card" }));
  mocks.inventory.mockResolvedValue([{ id: "s1", teamId: "team-a" }]);
  mocks.servers.mockResolvedValue({
    servers: [{ id: "s1", name: "web", description: "private note", latestCommands: [{ title: "private title" }] }],
    stats: { matching: 1 }, pageSize: 12,
  });
});

describe("the operations shared by chat and API tools", () => {
  it("resolves grouped actions, preserving an inner schedule action and rejecting unavailable tools", () => {
    const input = { taskId: "t1", action: "pause" };
    expect(parse("automation", { action: "schedule", input })).toEqual(parse("manage_cron", input));
    expect(parse("commands", { action: "run", input: { command: "uptime" } })).toMatchObject({
      tool: { name: "execute_command", kind: "change" }, args: { command: "uptime" },
    });
    expect(parse("config", { action: "rollback", input: {} })).toBeNull();
    expect(parse("api", { action: "call" })).toBeNull();
    expect(parse("commands", { action: "run", input: [] })).toBeNull();
    expect(parse("servers", { action: "unknown" })).toBeNull();
  });

  it("offers only the readable command actions and checks a grouped write again at proposal", async () => {
    const tools = offeredTools("FULL_AUTO", session);
    const commands = tools.find((tool) => tool.function.name === "commands");
    expect(commands?.function.parameters).toMatchObject({ properties: { action: { enum: ["result", "templates"] } } });
    const call = parse("commands", { action: "run", input: { command: "uptime" } })!;
    await expect(createHostedAction({ ...call, conversationId: "c", messageId: "m", userId: session.userId, session }))
      .rejects.toMatchObject({ name: "ForbiddenError" });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("offers inventory readers stored samples without a live probe and rechecks all grants on replay", async () => {
    const viewer: TeamSession = { ...session, permissions: ["ai:chat", "server:read"] };
    const group = offeredTools("ASSISTED", viewer).find(tool => tool.function.name === "servers");
    expect(group?.function.parameters).toMatchObject({ properties: {
      action: { enum: ["list", "status", "diagnosis"] },
      input: { anyOf: expect.arrayContaining([expect.objectContaining({ title: "list", properties: expect.objectContaining({ includeMetrics: { type: "boolean", description: expect.any(String) } }) })]) },
    } });
    mocks.inventory.mockResolvedValue([{ id: "s1" }, { id: "s2" }]);
    const checkedAt = new Date("2026-12-21T01:00:05Z");
    const metricsAt = new Date("2026-12-21T01:00:00Z");
    mocks.metrics.mockResolvedValue([{
      serverId: "s1", online: true, checkedAt, metricsAt, cpuUsage: 12.34, memUsage: 50, diskUsage: null, load1: 0.5,
      offlineReason: "private detail",
    }]);
    const { response, card } = await read("servers", { action: "list", input: { query: "web_%", includeMetrics: true } }, viewer);
    const access = serverTeamWhere(viewer);
    expect(mocks.inventory.mock.calls[0]![0].where).toEqual({ AND: [access, { OR: [
      { id: "web_%" },
      { name: { contains: "web\\_\\%", mode: "insensitive" } },
      { host: { contains: "web\\_\\%", mode: "insensitive" } },
    ] }] });
    expect(mocks.metrics).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: { serverId: { in: ["s1", "s2"] }, server: access },
    }));
    expect(response.data).toEqual({ servers: [
      { id: "s1", metrics: {
        online: true, checkedAt: checkedAt.toISOString(), sampledAt: metricsAt.toISOString(),
        cpuPercent: 12.3, memoryPercent: 50, diskPercent: null, load1: 0.5,
      } },
      { id: "s2", metrics: null },
    ] });
    const readOnly = { read: new Map([["s1", "team-a"], ["s2", "team-a"]]), connect: new Map() };
    expect(actionDisclosure(viewer, readOnly, card).allVisible).toBe(true);
    expect(actionDisclosure(viewer, grants, card).allVisible).toBe(false);
    expect(actionDisclosure({ ...viewer, permissions: ["ai:chat"] }, readOnly, card).allVisible).toBe(false);
  });

  it("keeps stored and live reads separate and rechecks the server on a stored snapshot", async () => {
    const viewer: TeamSession = { ...session, permissions: ["ai:chat", "server:read"] };
    expect(parse("servers", { action: "probe", input: { serverId: "s1" } })?.tool.name).toBe("get_server_status");
    expect(parse("servers", { action: "status", input: { serverQuery: "web" } })?.tool.name).toBe("get_server_status");
    mocks.metrics.mockResolvedValue([{ serverId: "s1", checkedAt: new Date(), online: false, offlineReason: "private failure" }]);
    const { response, card } = await read("servers", { action: "status", input: { server: "s1" } }, viewer);
    expect(mocks.servers).toHaveBeenCalledWith(viewer, { serverId: "s1" });
    expect(response.data).toMatchObject({ serverId: "s1", metrics: { online: false }, watchedServices: [] });
    expect(card.result).not.toContain("private");
    expect(actionDisclosure(viewer, { read: servers, connect: new Map() }, card).allVisible).toBe(true);
    expect(actionDisclosure(viewer, { read: new Map(), connect: new Map() }, card).allVisible).toBe(false);
  });

  it("checks the shared diagnosis input before writing and hides a diagnosis after any evidence grant is lost", async () => {
    const viewer: TeamSession = { ...session, permissions: [...session.permissions!, "notification:manage", "docker:manage"] };
    const diagnosis = (server: string, hours: number) => read("servers", { action: "diagnosis", input: { server, hours } }, viewer);
    await expect(diagnosis("  ", 6)).rejects.toThrow();
    await expect(diagnosis("s1", 169)).rejects.toThrow();
    expect(mocks.create).not.toHaveBeenCalled();
    mocks.diagnosis.mockResolvedValue({ serverId: "s1", hours: 6, executions: [], deployments: [], incidents: [] });
    const { response, card } = await diagnosis("web", 6);
    expect(mocks.diagnosis).toHaveBeenCalledWith(viewer, "s1", 6);
    expect(response.data).toMatchObject({ serverId: "s1", hours: 6 });
    expect(actionDisclosure(viewer, grants, card).allVisible).toBe(true);
    expect(actionDisclosure(viewer, { ...grants, connect: new Map() }, card).allVisible).toBe(true);
    for (const removed of ["deploy:read", "command:read", "notification:manage", "docker:manage"]) {
      const revoked = { ...viewer, permissions: viewer.permissions!.filter(grant => grant !== removed) };
      expect(actionDisclosure(revoked, grants, card).allVisible).toBe(false);
    }
    mocks.servers.mockResolvedValue({ servers: [{ id: "s1", name: "web" }, { id: "hidden", name: "web" }], stats: { matching: 2 }, pageSize: 12 });
    const ambiguous = await diagnosis("web", 6);
    expect(ambiguous.response).toMatchObject({ success: false, data: null });
    expect(ambiguous.response.error).not.toContain("hidden");
    expect(mocks.diagnosis).toHaveBeenCalledTimes(1);
  });

  it("requires current connect access when replaying recorded managed containers, including an empty list", async () => {
    const viewer: TeamSession = { ...session, permissions: [...session.permissions!, "docker:manage"] };
    mocks.diagnosis.mockResolvedValue({ serverId: "s1", containers: [{ slug: "worker", status: "running" }] });
    const { card } = await read("servers", { action: "diagnosis", input: { server: "s1" } }, viewer);
    const readOnly = { ...grants, connect: new Map() };
    expect(actionDisclosure(viewer, grants, card).allVisible).toBe(true);
    expect(actionDisclosure(viewer, readOnly, card).allVisible).toBe(false);
    const nested = { ...card, result: JSON.stringify({ data: { serverId: "s1", containers: [] } }) };
    expect(actionDisclosure(viewer, readOnly, nested).allVisible).toBe(false);
  });

  it("reads recent task statuses without copying private titles, storage paths or logs into chat", async () => {
    mocks.tasks.mockResolvedValue({ tasks: [
      { id: "job:j", source: "job", title: "sensitive job" },
      { id: "sync:s", source: "sync", title: "sensitive path" },
      { id: "command:c1", source: "command", status: "failed", commandRequestId: "c1", title: "sensitive command", logPreview: ["sensitive log"] },
      { id: "deployment:d", source: "deployment", status: "failed" },
    ] });
    const { response, card } = await read("tasks", { action: "list", input: { status: "failed", limit: 1 } });
    expect(mocks.tasks).toHaveBeenCalledWith({ sort: "recent", status: "failed", limit: 50 }, session);
    expect(response.data).toMatchObject({ tasks: [{ id: "command:c1", status: "failed", commandRequestId: "c1" }] });
    expect(card.result).not.toContain("sensitive");
    expect(actionDisclosure(session, grants, card).allVisible).toBe(true);
    expect(actionDisclosure({ ...session, permissions: ["task:read"] }, grants, card).allVisible).toBe(false);
    expect(actionDisclosure({ ...session, currentTeamId: "team-b" }, grants, card).allVisible).toBe(false);
  });

  it("binds masked command output to the current viewer, approval permission and every server", async () => {
    mocks.command.mockResolvedValue({
      id: "c1", status: "COMPLETED", command: "private script", commandHidden: false,
      targets: [
        { server: { id: "s1", name: "web" }, status: "COMPLETED", exitCode: 0, stdout: "[REDACTED]" },
        { server: { id: "s2", name: "elsewhere" }, status: "COMPLETED", exitCode: 0, stdout: "other output" },
      ],
    });
    const { response, card } = await read("commands", { action: "result", input: { id: "c1" } });
    expect(mocks.command).toHaveBeenCalledWith(session, "c1", { stdout: 2048, stderr: 1024 });
    expect(response.data).toMatchObject({ targets: [{ serverId: "s1", stdout: "[REDACTED]", exitCode: 0 }] });
    expect(card.result).not.toContain("private script");
    expect(card.result).not.toContain("other output");
    expect(actionDisclosure(session, grants, card).allVisible).toBe(true);
    expect(actionDisclosure(session, { ...grants, connect: new Map() }, card).allVisible).toBe(false);
    expect(actionDisclosure({ ...session, userId: "u2" }, grants, card).allVisible).toBe(false);
    expect(actionDisclosure({ ...session, permissions: ["command:read", "server:read"] }, grants, card).allVisible).toBe(false);
    expect(actionDisclosure(session, grants, { ...card, params: "{}" }).allVisible).toBe(false);
  });

  it("shows only status for a hidden command and gives no data for an inaccessible one", async () => {
    mocks.command.mockResolvedValueOnce({
      id: "c1", status: "PENDING_APPROVAL", commandHidden: true,
      targets: [{ server: { id: "s1", name: "web" }, status: "PENDING", stdout: "private output" }],
    }).mockResolvedValueOnce(null);
    const args = { action: "result", input: { id: "c1" } };
    const { response, card } = await read("commands", args);
    expect(response.data).toMatchObject({ commandHidden: true, waitingForApproval: true });
    expect(card.result).not.toContain("private output");
    expect((await read("commands", args)).response).toMatchObject({ success: false, data: null });
  });
});
