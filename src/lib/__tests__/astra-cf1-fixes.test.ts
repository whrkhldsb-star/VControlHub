import { createHash, createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/settings/route";
import { getApprovalPolicySettings } from "@/lib/command/approval-policy-settings";
import { issueInstallReveal } from "@/lib/quick-service/install-reveal";
import { exportSettings } from "@/lib/system/export-collectors";
import { approvalReceiptId, matchingApprovalReceiptIds } from "@/lib/command/approval-identity";
import { verifyTwoFactorChallenge } from "@/lib/auth/two-factor-challenge";
import { createTwoFactorRecoveryCodes, findMatchingTwoFactorRecoveryCode } from "@/lib/auth/two-factor-recovery";
import { config } from "@/lib/config/env";
import { retryScheduledTask } from "@/lib/scheduled-task/service";
import { dispatchDueScheduledTasks } from "@/lib/scheduled-task/worker";
import { hostedEndpointFingerprint } from "@/lib/ai/hosted-endpoint";
import type { SessionPayload } from "@/lib/auth/session";

const { db, ownerSession, executeAuth, enqueue } = vi.hoisted(() => ({
  db: {
    setting: { findMany: vi.fn(), create: vi.fn() }, approvalPolicyOverride: { findMany: vi.fn() },
    $queryRaw: vi.fn(), $transaction: vi.fn(), server: { findMany: vi.fn() }, executionLog: { createMany: vi.fn() },
    commandRequest: { findFirst: vi.fn(), create: vi.fn() }, commandTarget: { findMany: vi.fn() },
    scheduledTask: { findFirst: vi.fn(), findUnique: vi.fn(), findMany: vi.fn(), findUniqueOrThrow: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    scheduledTaskRun: { create: vi.fn(), createMany: vi.fn(), findUniqueOrThrow: vi.fn() },
  }, ownerSession: vi.fn(), executeAuth: vi.fn(), enqueue: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/http/api-guard", () => ({ withApiRoute: (_req: Request, _options: unknown, handle: () => unknown) => handle() }));
vi.mock("@/lib/api-token/authorization", () => ({ loadJobOwnerSession: ownerSession }));
vi.mock("@/lib/auth/command-execution-authz", () => ({ assertRequesterMayExecuteCommand: executeAuth }));
vi.mock("@/lib/command/service-execution", () => ({ enqueueApprovedCommandExecution: enqueue, cancelActiveCommandChild: vi.fn() }));
vi.mock("@/lib/ws/operation-task-events", () => ({ publishOperationTasksUpdated: vi.fn() }));
vi.mock("@/lib/notification/service", () => ({ notifyCommandPending: vi.fn(async () => {}), notifyCommandResult: vi.fn(async () => {}) }));

const server = { id: "server", host: "node.example", port: 22, username: "user", hostKeySha256: "pin", managementMode: "DIRECT",
  agentTokenHash: null, teamId: "team", operatingSystem: "LINUX", connectionType: "PASSWORD", sshKeyId: null, enabled: true };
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

it.each(["standard", "full"] as const)("%s exports omit even an unconsumed install credential", async mode => {
  await issueInstallReveal({ userId: "operator", teamId: null, serverId: null, slug: "alist" }, "container", {
    accessUrl: null, credentials: [{ label: "admin", value: "test-credential" }], notes: [],
  });
  const row = db.setting.create.mock.lastCall![0].data;
  expect(row.key).toMatch(/^quick-service\.reveal\.[0-9a-f]{64}$/);
  const ordinary = { key: "platform.name", value: "hub" };
  db.setting.findMany.mockResolvedValue([row, ordinary]);
  expect(await exportSettings(mode, "global")).toEqual([ordinary]);
  expect(db.setting.findMany.mock.lastCall![0].where.NOT).toContainEqual({ key: { startsWith: "quick-service.reveal." } });
});

it("matches a legacy receipt only when the original password endpoint still has no SSH key", () => {
  const legacy = (connectionType: string) => "approval-" + createHash("sha256").update(JSON.stringify([
    "target", server.host, 22, "user", "pin", "DIRECT", null, "team", "LINUX", connectionType,
  ])).digest("hex");
  expect(approvalReceiptId("target", server)).toMatch(/^approval-v2-/);
  expect(matchingApprovalReceiptIds("target", server)).toContain(legacy("PASSWORD"));
  for (const change of [{ sshKeyId: "key" }, { host: "changed.example" }, { connectionType: "SSH_KEY" }, { connectionType: "SSH_KEY", sshKeyId: "key" }]) {
    const changed = { ...server, ...change };
    expect(matchingApprovalReceiptIds("target", changed)).not.toContain(legacy(changed.connectionType));
  }
});

it("counts a valid legacy HMAC among the atomic update's remaining entries", async () => {
  const legacyCode = "ABCD-EFGH-JKLM";
  const legacy = createHmac("sha256", config.auth.sessionSecret || "dev-only-session-secret-change-me")
    .update("vcontrolhub:2fa-recovery:ABCDEFGHJKLM").digest("base64url");
  expect(findMatchingTwoFactorRecoveryCode(legacyCode, [legacy])).toBe(legacy);
  db.$queryRaw.mockResolvedValue([{ remaining: [legacy, "v2:unreadable", "bad-hash"] }]);
  const { hashes, codes } = createTwoFactorRecoveryCodes(1);
  expect(await verifyTwoFactorChallenge({ userId: "user", code: codes[0]!, sealedSecret: "seed", storedRecoveryCodes: hashes }))
    .toEqual({ valid: true, usedRecoveryCode: true, remainingUsableRecoveryCodes: 1 });
});

describe.each(["worker", "manual"])("AI schedules via %s", path => {
  it.each([
    { self: true, execute: true, policy: "high_risk", requested: false, approved: true },
    { self: false, execute: true, policy: "high_risk", requested: false, approved: false },
    { self: true, execute: false, policy: "high_risk", requested: false, approved: false },
    { self: true, execute: true, policy: "always", requested: false, approved: false },
    { self: true, execute: true, policy: "high_risk", requested: true, approved: false },
  ])("uses the creator's live permissions for a high-risk command: %j", async ({ self, execute, policy, requested, approved }) => {
    const initiator: SessionPayload = { userId: "other-admin", username: "admin", roles: ["admin"], currentTeamId: "team", mustChangePassword: false };
    ownerSession.mockResolvedValue({ ...initiator, userId: "creator", roles: self ? ["admin"] : [], permissions: execute ? ["command:execute"] : [] });
    executeAuth.mockResolvedValue({ ok: true }); enqueue.mockResolvedValue(undefined);
    db.setting.findMany.mockResolvedValue([{ key: "ai.commandApprovalPolicy", value: policy }]);
    db.approvalPolicyOverride.findMany.mockResolvedValue([]);
    const task = { id: "task", name: "Restart demo", command: "systemctl restart demo", source: "AI", approvalRequired: requested,
      createdById: "creator", teamId: "team", serverIds: [server.id], expectedEndpointFingerprints: [hostedEndpointFingerprint(server)],
      updatedAt: new Date(1), nextRunAt: new Date(2), claimedOccurrenceAt: null, status: "ACTIVE", definitionVersion: 1, scheduleType: "ONCE" };
    db.scheduledTask.findMany.mockResolvedValue([task]); db.scheduledTask.findFirst.mockResolvedValue(task);
    let live = { ...task };
    db.scheduledTask.updateMany.mockImplementation(({ data }) => { live = { ...live, ...data }; return { count: 1 }; });
    db.scheduledTask.findUnique.mockImplementation(() => live); db.scheduledTask.findUniqueOrThrow.mockImplementation(() => live);
    db.scheduledTaskRun.createMany.mockResolvedValue({ count: 1 });
    db.$transaction.mockImplementation(fn => fn(db)); db.$queryRaw.mockResolvedValue([server]);
    db.server.findMany.mockResolvedValue([server]); db.commandRequest.create.mockImplementation(({ data }) => ({ id: "request", ...data }));
    db.commandTarget.findMany.mockResolvedValue([{ id: "target", serverId: server.id, server }]);
    if (path === "manual") await retryScheduledTask(task.id, initiator);
    else expect(await dispatchDueScheduledTasks("test")).toEqual({ dispatched: 1 });
    expect(db.commandRequest.create.mock.lastCall![0].data).toMatchObject({ riskLevel: "high", origin: "SCHEDULED_TASK", requesterId: "creator",
      status: approved ? "APPROVED" : "PENDING_APPROVAL", decisionSource: approved ? "STANDING_APPROVAL" : null });
    if (!requested) expect(ownerSession).toHaveBeenCalledWith("creator", "team", db);
    expect(enqueue).toHaveBeenCalledTimes(approved ? 1 : 0);
    expect(db.executionLog.createMany).toHaveBeenCalledOnce();
  });
});
