import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { emptyDisclosureDependencies, encodeAssistantDisclosure, type DisclosureDependencies } from "@/lib/ai/hosted-disclosure";
import { ForbiddenError } from "@/lib/errors";
import { playbookRiskInputsSha256, renderPlaybookCommands, reviewedPlaybookGuards } from "@/lib/playbook/execution-definition";
import { executePlaybookChain } from "@/lib/playbook/executor";
import type { PlaybookStep } from "@/lib/playbook/types";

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
const commandStep: PlaybookStep = { id: "step", type: "run_command", name: "Inspect", retry: 2, timeoutSec: 12,
  config: { command: "echo {{label}}", variables: { label: "reviewed" }, serverIds: ["node"] } };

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
  it.each([{ sshKeyId: "replacement" }, { host: "new.test" }, { operatingSystem: "WINDOWS" }, { policyTags: ["changed"] }])(
    "S2-P1-2: a reviewed step retry locks and checks the same endpoint and risk inputs: %j", async change => {
      const server = endpoint("node");
      const steps = [commandStep];
      const digest = playbookRiskInputsSha256(renderPlaybookCommands(steps), new Map([[server.id, server]]));
      const guards = reviewedPlaybookGuards(steps, digest);
      db.$queryRaw.mockResolvedValueOnce([server]).mockResolvedValue([{ ...server, ...change }]);
      await guards.checkRun(tx);
      db.server.findMany.mockResolvedValue([server]);
      const run = await executePlaybookChain({ reviewedCommand: guards.checkCommand, playbook: { id: "pb", steps }, runId: "run", dryRun: false, requesterId: viewer.userId, teamId: "team",
        resumeResults: [{ stepId: "step", attempt: 1, status: "running", startedAt: new Date().toISOString(), completedAt: "", summary: "" }] });
      expect(run.results[0]).toMatchObject({ status: "failed", attempt: 1, error: expect.any(String) });
      expect(db.$queryRaw).toHaveBeenCalledTimes(2);
      expect(sql(db.$queryRaw.mock.lastCall![0])).toContain("FOR SHARE");
      expect(db.commandRequest.create).not.toHaveBeenCalled();
      await expect(guards.checkCommand(tx, "step", "edited", [server.id])).rejects.toThrow(ForbiddenError);
    });
});
