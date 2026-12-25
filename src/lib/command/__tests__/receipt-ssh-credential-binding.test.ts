import { beforeEach, describe, expect, it, vi } from "vitest";
import { emptyDisclosureDependencies, encodeAssistantDisclosure, type DisclosureDependencies } from "@/lib/ai/hosted-disclosure";
import { approvalReceiptId } from "@/lib/command/approval-identity";

const { db, retrieval, reserve, claim } = vi.hoisted(() => ({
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

type Row = Record<string, unknown>;
const now = new Date("2026-12-02T08:00:00Z");
const envelope = (deps: Partial<DisclosureDependencies> = {}) => encodeAssistantDisclosure({ ...emptyDisclosureDependencies(), ...deps });
const endpoint = (id: string) => ({ id, name: id, enabled: true, host: `${id}.test`, port: 22, username: "reviewer", connectionType: "SSH_KEY",
  sshKeyId: "key-1", managementMode: "DIRECT", agentTokenHash: null, operatingSystem: "LINUX", teamId: "team", hostKeySha256: "pin", policyTags: ["daily"] });
function conversation(messages: Row[] = [], extra: Row = {}) {
  db.aiConversation.findFirst.mockResolvedValue({ id: "conv", provider: { id: "provider" }, model: "test", hostingEnabled: true, automationMode: "ASSISTED",
    pinnedServerIds: [], createdAt: now, updatedAt: now, messages: [...messages].reverse(), ...extra });
}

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
  it("S2-P2-1: SSH credential reassignment invalidates a durable receipt even when host, login and host key match", () => {
    const server = endpoint("node");
    const original = approvalReceiptId("target", server);
    expect(approvalReceiptId("target", { ...server })).toBe(original);
    expect(approvalReceiptId("target", { ...server, sshKeyId: "key-2" })).not.toBe(original);
    expect(approvalReceiptId("target", { ...server, sshKeyId: null })).not.toBe(original);
  });
});
