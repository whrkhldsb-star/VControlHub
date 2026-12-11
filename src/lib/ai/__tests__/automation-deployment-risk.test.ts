import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const model = () => ({
    findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), count: vi.fn(), deleteMany: vi.fn(),
    updateMany: vi.fn(), update: vi.fn(), create: vi.fn(), createMany: vi.fn(), upsert: vi.fn(),
  });
  return {
    $transaction: vi.fn(), $queryRaw: vi.fn(), $executeRaw: vi.fn(),
    aiConversation: model(), aiHostedAction: model(), aiMessage: model(), aiProvider: model(), server: model(),
    knowledgeBase: model(), knowledgeDocument: model(), knowledgeChunk: model(), setting: model(),
    approvalPolicyOverride: model(), team: model(),
  };
});

vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
import { buildCommand } from "@/lib/ai/hosted-command-builder";
import { getToolByName } from "@/lib/ai/hosted-tools";
import { classifyCommandRisk } from "@/lib/command/risk-classifier";

beforeEach(() => {
  vi.resetAllMocks();
});

/* ── S1-P2-3 ────────────────────────────────────────────────────────── */

describe("S1-P2-3 an automation and a deployment are as risky as what they run", () => {
  it("no longer marks every call critical", () => {
    expect(getToolByName("create_automation_task")!.riskLevel).toBe("medium");
    expect(getToolByName("deploy_docker")!.riskLevel).toBe("high");
    // The commands themselves decide: a disk check is low, a destructive one is still critical.
    expect(classifyCommandRisk("df -h", "LINUX").level).toBe("low");
    expect(classifyCommandRisk("rm -rf /var/lib/app/*", "LINUX").level).not.toBe("low");
    expect(classifyCommandRisk(buildCommand("deploy_docker", { imageName: "nginx:1.27", containerName: "web", ports: "80:80" })!, "LINUX"))
      .toMatchObject({ level: "high", denylisted: false });
  });
});
