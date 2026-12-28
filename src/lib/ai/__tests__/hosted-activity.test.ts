import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TeamSession } from "@/lib/auth/team-scope";
import { actionDisclosure, type ServerDisclosureGrants } from "../hosted-disclosure";
import { offeredTools } from "../hosted-helpers";
import { createHostedAction, executeSafeAction, parseToolCall } from "../hosted-service";
import { publicHostedParams } from "../hosted-snapshot";

const mocks = vi.hoisted(() => ({ tasks: vi.fn(), command: vi.fn(), create: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { server: { findMany: async () => [{ id: "s1", teamId: "team-a" }] } } }));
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

async function read(name: string, args: unknown) {
  const call = parse(name, args)!;
  const action = await createHostedAction({ ...call, conversationId: "c", messageId: "m", userId: session.userId, session });
  const params = JSON.parse(action.params);
  const response = await executeSafeAction({ ...action, params }, { session, locale: "en" });
  expect(publicHostedParams(params)).toEqual(call.args);
  return { response, card: { ...action, result: JSON.stringify(response.data) } };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.create.mockImplementation(async ({ data }) => ({ ...data, id: "card" }));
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
