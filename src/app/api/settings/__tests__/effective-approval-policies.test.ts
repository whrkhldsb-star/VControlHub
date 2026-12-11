import { beforeEach, expect, it, vi } from "vitest";
import { GET } from "@/app/api/settings/route";
import { getApprovalPolicySettings } from "@/lib/command/approval-policy-settings";

const { db, ownerSession, executeAuth } = vi.hoisted(() => ({
  db: {
    setting: { findMany: vi.fn(), create: vi.fn() }, approvalPolicyOverride: { findMany: vi.fn() },
    $queryRaw: vi.fn(), $transaction: vi.fn(), server: { findMany: vi.fn() }, executionLog: { createMany: vi.fn() },
    commandRequest: { findFirst: vi.fn(), create: vi.fn() }, commandTarget: { findMany: vi.fn() },
    scheduledTask: { findFirst: vi.fn(), findUnique: vi.fn(), findMany: vi.fn(), findUniqueOrThrow: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    scheduledTaskRun: { create: vi.fn(), createMany: vi.fn(), findUniqueOrThrow: vi.fn() },
  }, ownerSession: vi.fn(), executeAuth: vi.fn(), enqueue: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/auth/api-guard", () => ({ withApiRoute: (_req: Request, _options: unknown, handle: () => unknown) => handle() }));
vi.mock("@/lib/api-token/authorization", () => ({ loadJobOwnerSession: ownerSession }));
vi.mock("@/lib/auth/command-execution-authz", () => ({ assertRequesterMayExecuteCommand: executeAuth }));
beforeEach(() => { vi.resetAllMocks(); db.setting.findMany.mockResolvedValue([]); });

it("GET /api/settings agrees with all six effective approval policies when no setting rows exist", async () => {
  const response = await GET(new Request("https://hub.example/api/settings"));
  expect(response.status).toBe(200);
  const { settings } = await response.json();
  const policy = await getApprovalPolicySettings({ fresh: true });
  expect(settings).toMatchObject({ "command.approvalPolicy": policy.commandApprovalPolicy, "ai.commandApprovalPolicy": policy.aiCommandApprovalPolicy,
    "deploy.approvalPolicy": policy.deployApprovalPolicy, "command.selfReview": policy.commandSelfReview,
    "ai.maxAutomationMode": policy.aiMaxAutomationMode, "ai.fullAutoAllowCritical": String(policy.aiFullAutoAllowCritical) });
});
