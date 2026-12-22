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
import { getToolByName, HOSTED_TOOLS } from "@/lib/ai/hosted-tools";
import { classifyCommandRisk } from "@/lib/command/risk-classifier";

beforeEach(() => {
  vi.resetAllMocks();
});

describe("the assistant's tools are as risky as what they run", () => {
  it.each([
    ["restart_service", { serviceName: "nginx" }],
    ["deploy_docker", { imageName: "nginx:1.27", containerName: "web", ports: "80:80", envVars: '{"MODE":"prod"}' }],
    ["modify_config", { configPath: "/etc/nginx/conf.d/app.conf", content: "server { listen 80; }\n", changeId: "c".repeat(24), expectedBeforeSha256: "a".repeat(64) }],
  ] as const)("rates what %s builds as everyday work", (tool, args) => {
    const command = buildCommand(getToolByName(tool)!.actionType, args);
    expect(command).toBeTruthy();
    const assessment = classifyCommandRisk(command!, "LINUX");
    expect(assessment, assessment.reasons.join(", ")).toMatchObject({ level: "medium", denylisted: false });
  });

  it("keeps every tool's own floor at medium or below", () => {
    for (const tool of HOSTED_TOOLS) expect(["low", "medium"], tool.name).toContain(tool.riskLevel);
  });
});
