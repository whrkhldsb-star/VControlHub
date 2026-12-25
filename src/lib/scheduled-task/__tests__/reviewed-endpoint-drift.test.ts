import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { emptyDisclosureDependencies, encodeAssistantDisclosure, type DisclosureDependencies } from "@/lib/ai/hosted-disclosure";
import { hostedEndpointFingerprint } from "@/lib/command";
import { executeAutomationProposal, materializeAutomationProposal } from "@/lib/ai/automation-service";
import { approvalReceiptId } from "@/lib/command/approval-identity";
import { createCommandRequest } from "@/lib/command/service-requests";
import { BusinessError } from "@/lib/errors";
import { lockScheduledTaskForDispatch } from "@/lib/scheduled-task/dispatch-guard";
import { retryScheduledTask } from "@/lib/scheduled-task/service";

const { db, retrieval, reserve, claim, tails } = vi.hoisted(() => ({
  provider: vi.fn(), retrieval: vi.fn(), search: vi.fn(), reserve: vi.fn(), claim: vi.fn(), tails: vi.fn(),
  db: {
    aiConversation: { findFirst: vi.fn() }, aiMessage: { create: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn() },
    aiHostedAction: { create: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    commandTemplate: { findFirst: vi.fn() }, commandRequest: { create: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn() },
    commandTarget: { findMany: vi.fn() }, executionLog: { createMany: vi.fn() }, server: { findMany: vi.fn(), count: vi.fn() },
    scheduledTask: { create: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn() }, knowledgeBase: { findMany: vi.fn() },
    playbook: { findFirst: vi.fn() }, playbookRun: { updateMany: vi.fn() }, setting: { findMany: vi.fn() }, user: { findUnique: vi.fn() },
    approvalPolicyOverride: { findMany: vi.fn() }, $queryRaw: vi.fn(), $transaction: vi.fn(),
  },
}));
vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/command/service-execution", () => ({ enqueueApprovedCommandExecution: vi.fn(async () => {}), cancelActiveCommandChild: vi.fn() }));
vi.mock("@/lib/notification/service", () => ({ notifyCommandResult: vi.fn(async () => {}), notifyCommandPending: vi.fn(async () => {}), createNotification: vi.fn() }));
vi.mock("@/lib/command/target-output", () => ({ fetchTargetOutputTails: tails, COMMAND_DETAIL_OUTPUT_TAIL_CHARS: 8_000 }));
vi.mock("@/lib/notification/operation-task-events", () => ({ publishOperationTasksUpdated: vi.fn() }));
vi.mock("@/lib/job/events", () => ({ recordJobEvent: vi.fn() }));
vi.mock("@/lib/playbook/service", () => ({ assertPlaybookCommandStepsInScope: vi.fn() }));

type Row = Record<string, unknown>;
const now = new Date("2026-12-02T08:00:00Z");
const viewer: SessionPayload = { userId: "reader", username: "reader", roles: [], currentTeamId: "team", mustChangePassword: false,
  permissions: ["ai:chat", "server:read", "server:ssh", "command:read", "command:create", "command:execute", "playbook:run", "playbook:read"] };
const envelope = (deps: Partial<DisclosureDependencies> = {}) => encodeAssistantDisclosure({ ...emptyDisclosureDependencies(), ...deps });
const endpoint = (id: string) => ({ id, name: id, enabled: true, host: `${id}.test`, port: 22, username: "reviewer", connectionType: "SSH_KEY",
  sshKeyId: "key-1", managementMode: "DIRECT", agentTokenHash: null, operatingSystem: "LINUX", teamId: "team", hostKeySha256: "pin", policyTags: ["daily"] });
const sql = (template: TemplateStringsArray) => template.join("?");
const tx = db as unknown as Prisma.TransactionClient;
function conversation(messages: Row[] = [], extra: Row = {}) {
  db.aiConversation.findFirst.mockResolvedValue({ id: "conv", provider: { id: "provider" }, model: "test", hostingEnabled: true, automationMode: "ASSISTED",
    pinnedServerIds: [], createdAt: now, updatedAt: now, messages: [...messages].reverse(), ...extra });
}
const plan = { name: "Report uptime", plan: "Read uptime", reason: "Daily report", executionMode: "daily", dailyTime: "03:30", targetScope: "all", command: "uptime", approvalMode: "every_run" };

beforeEach(() => {
  vi.resetAllMocks();
  db.$transaction.mockImplementation((work: (client: typeof db) => unknown) => work(db));
  db.$queryRaw.mockResolvedValue([{ hostingEnabled: true, automationMode: "ASSISTED" }]);
  db.server.findMany.mockResolvedValue([]); db.server.count.mockResolvedValue(1);
  db.knowledgeBase.findMany.mockResolvedValue([]); db.aiHostedAction.findMany.mockResolvedValue([]);
  db.aiMessage.findMany.mockResolvedValue([]); db.aiMessage.findFirst.mockResolvedValue({ disclosure: envelope() });
  db.aiMessage.create.mockResolvedValue({ id: "assistant" }); db.aiMessage.deleteMany.mockResolvedValue({ count: 1 });
  db.aiHostedAction.create.mockImplementation(({ data }) => ({ id: "action", ...data }));
  db.aiHostedAction.updateMany.mockResolvedValue({ count: 1 }); db.playbookRun.updateMany.mockResolvedValue({ count: 1 });
  db.commandRequest.findFirst.mockResolvedValue(null); db.commandRequest.findUnique.mockResolvedValue(null);
  db.setting.findMany.mockResolvedValue([]); db.approvalPolicyOverride.findMany.mockResolvedValue([]);
  retrieval.mockResolvedValue({ hits: [], context: "" }); reserve.mockResolvedValue({ id: "question" }); claim.mockResolvedValue({ id: "question" });
  conversation();
});

describe("reviewed execution", () => {
  it("S2-P1-1 / S3-P1-3: saves ordered endpoints and refuses drift during schedule creation, occurrence and manual retry", async () => {
    const a = endpoint("a"), b = endpoint("b");
    db.server.findMany.mockResolvedValue([b, a]);
    const proposal = await materializeAutomationProposal(plan, viewer);
    const expected = [a, b].map(hostedEndpointFingerprint);
    expect(proposal.targetEndpointFingerprints).toEqual(expected);
    db.server.findMany.mockResolvedValue([{ ...a, name: "z" }, b]); // Display order has changed since review.
    let live = [a, b];
    db.$queryRaw.mockImplementation((query: TemplateStringsArray) => sql(query).includes("FROM servers") ? live : []);
    db.scheduledTask.create.mockImplementation(({ data }) => data);
    await executeAutomationProposal(proposal, viewer, "proposal", "team");
    expect(db.scheduledTask.create.mock.lastCall![0].data).toMatchObject({ serverIds: ["a", "b"], expectedEndpointFingerprints: expected });
    live = [a, { ...b, sshKeyId: "new-key" }];
    await expect(executeAutomationProposal(proposal, viewer, "other", "team")).rejects.toThrow(BusinessError);
    expect(db.scheduledTask.create).toHaveBeenCalledOnce();

    const definition = { id: "task", name: "report", source: "AI", approvalRequired: false, command: "uptime", serverIds: ["a", "b"], expectedEndpointFingerprints: expected,
      expectedOperatingSystem: "LINUX", teamId: "team", createdById: viewer.userId, updatedAt: now, status: "ACTIVE", claimedOccurrenceAt: now, nextRunAt: now };
    const occurrence = { ...definition, taskId: "task", lease: now, revision: now, occurrence: now };
    db.scheduledTask.findUnique.mockResolvedValue(definition); db.scheduledTask.findFirst.mockResolvedValue(definition);
    await expect(lockScheduledTaskForDispatch(tx, occurrence)).rejects.toThrow(BusinessError);
    await expect(retryScheduledTask("task", viewer)).rejects.toThrow(BusinessError);
    expect(db.commandRequest.create).not.toHaveBeenCalled();
    live = [b, a];
    await expect(lockScheduledTaskForDispatch(tx, occurrence)).resolves.toMatchObject({ approvalRequired: false, recordEndpointReceipts: true });
    db.commandRequest.create.mockResolvedValue({ id: "request", teamId: "team", targets: [] });
    db.commandTarget.findMany.mockResolvedValue([a, b].map(server => ({ id: `target-${server.id}`, serverId: server.id, server })));
    await createCommandRequest({ title: "report", command: "uptime", submissionMode: "user", requesterId: viewer.userId, teamId: "team", serverIds: ["a", "b"], idempotencyKey: "scheduled-task:task:now" },
      undefined, undefined, undefined, { origin: "SCHEDULED_TASK", scheduledTaskGuard: client => lockScheduledTaskForDispatch(client, occurrence) });
    expect(db.executionLog.createMany.mock.lastCall![0].data.map((row: Row) => row.id)).toEqual([a, b].map(s => approvalReceiptId(`target-${s.id}`, s)));
    const legacy = { ...definition, expectedEndpointFingerprints: null };
    db.scheduledTask.findUnique.mockResolvedValue(legacy); db.scheduledTask.findFirst.mockResolvedValue(legacy);
    await expect(lockScheduledTaskForDispatch(tx, { ...occurrence, expectedEndpointFingerprints: null })).rejects.toThrow(BusinessError);
    await expect(retryScheduledTask("task", viewer)).rejects.toThrow(BusinessError);
    expect(db.commandRequest.create).toHaveBeenCalledOnce();
  });
});
