import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { commandRiskAckKind } from "@/lib/command/risk-ack";
import { reviewCommandSchema } from "@/lib/command/schema";
import { deriveApprovalReason, listRequestsRequiringIndividualReview, reviewCommandRequest } from "@/lib/command/service-requests";
import { BusinessError } from "@/lib/errors";
import { stopPlaybookRunWorkerForTests } from "@/lib/playbook/worker";

const { db, policy, createCommand, cancelCommand, jobs, lease, audit } = vi.hoisted(() => {
  const fn = () => vi.fn();
  return {
    policy: { commandSelfReview: "approvers" as "approvers" | "platform_admins", deploy: "always" as "always" | "high_risk" | "never" },
    createCommand: vi.fn(), cancelCommand: vi.fn(),
    jobs: { claimNextJob: vi.fn(), completeJob: vi.fn(), failJob: vi.fn(), failJobTerminal: vi.fn(), heartbeatJob: vi.fn(), enqueueJob: vi.fn(), pruneTerminalJobsByType: vi.fn() },
    lease: { run: vi.fn() },
    audit: { user: vi.fn(), system: vi.fn() },
    db: {
      playbook: { create: fn(), findFirst: fn(), findUnique: fn(), updateMany: fn() },
      playbookRun: { create: fn(), findFirst: fn(), findUnique: fn(), update: fn(), updateMany: fn() },
      job: { updateMany: fn() },
      commandRequest: { findFirst: fn(), findMany: fn(), findUnique: fn(), findUniqueOrThrow: fn(), updateMany: fn() },
      commandTarget: { findMany: fn(), updateMany: fn() },
      commandApproval: { create: fn() },
      executionLog: { create: fn(), createMany: fn(), findMany: fn(), findFirst: fn() },
      scheduledTask: { findFirst: fn(), findMany: fn(), updateMany: fn() },
      scheduledTaskRun: { findFirst: fn(), findMany: fn(), findUnique: fn(), updateMany: fn() },
      server: { findMany: fn() },
      commandTemplate: { findFirst: fn() },
      deploymentRun: { create: fn(), findFirst: fn(), findUnique: fn(), findUniqueOrThrow: fn(), update: fn(), updateMany: fn() },
      deploymentSnapshot: { create: fn() },
      deploymentRollbackRun: { create: fn(), findMany: fn(), update: fn() },
      alertRule: { findFirst: fn() },
      team: { count: fn() },
      $queryRaw: fn(), $executeRaw: fn(), $transaction: fn(),
    },
  };
});

vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: audit.user, auditSystemAction: audit.system }));
vi.mock("@/lib/concurrency/advisory-lock", async (original) => ({
  ...await original<typeof import("@/lib/concurrency/advisory-lock")>(),
  acquireAdvisoryLock: vi.fn(async () => async () => {}),
  tryAcquireAdvisoryLock: vi.fn(async () => async () => {}),
}));
// The command service is what deployments, playbook steps and cancellations call into: what they ask of it is asserted.
vi.mock("@/lib/command/service", () => ({ createCommandRequest: createCommand, cancelCommandRequest: cancelCommand }));
vi.mock("@/lib/command/service-execution", () => ({ enqueueApprovedCommandExecution: vi.fn(async () => {}), cancelActiveCommandChild: vi.fn() }));
vi.mock("@/lib/command/approval-policy-settings", () => {
  const snapshot = () => ({
    commandApprovalPolicy: "never", aiCommandApprovalPolicy: "high_risk", deployApprovalPolicy: policy.deploy,
    commandSelfReview: policy.commandSelfReview, aiMaxAutomationMode: "full_auto", aiFullAutoAllowCritical: true,
  });
  return {
    getApprovalPolicySettings: vi.fn(async () => snapshot()),
    getScopedApprovalPolicies: vi.fn(async () => ({ policies: snapshot(), platform: snapshot(), overridden: false, degraded: false, matchedRules: [], perTarget: [] })),
  };
});
vi.mock("@/lib/notification/service", () => ({
  notifyCommandResult: vi.fn(async () => {}), notifyCommandPending: vi.fn(async () => {}), notifyTaskConsecutiveFailed: vi.fn(async () => {}), createNotification: vi.fn(),
}));
vi.mock("@/lib/notification/operation-task-events", () => ({ publishOperationTasksUpdated: vi.fn() }));
vi.mock("@/lib/job/events", () => ({ recordJobEvent: vi.fn() }));
vi.mock("@/lib/job/service", () => jobs);
vi.mock("@/lib/job/heartbeat-runner", async (original) => ({
  ...await original<typeof import("@/lib/job/heartbeat-runner")>(),
  runWithLeaseHeartbeat: (input: { jobId: string }) => lease.run(input.jobId),
}));

type Row = Record<string, unknown>;
const operator: SessionPayload = {
  userId: "operator", username: "operator", roles: [], currentTeamId: "team", mustChangePassword: false,
  permissions: ["server:read", "server:ssh", "command:read", "command:create", "command:execute", "deploy:read", "deploy:run", "playbook:read", "playbook:manage", "playbook:run"],
};
const approver: SessionPayload = { ...operator, userId: "approver", username: "approver", permissions: [...operator.permissions!, "command:approve"] };
const endpoint = (id: string, extra: Row = {}) => ({
  id, name: id, enabled: true, host: `${id}.test`, port: 22, username: "ops", connectionType: "SSH_KEY", sshKeyId: "key-1",
  managementMode: "DIRECT", agentTokenHash: null, operatingSystem: "LINUX", teamId: "team", hostKeySha256: "pin", policyTags: [],
  onboardingStatus: "READY", agentLastSeenAt: null, latestMetric: null, ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  policy.commandSelfReview = "approvers";
  policy.deploy = "always";
  stopPlaybookRunWorkerForTests();
  for (const model of Object.values(db)) {
    if (typeof model === "function") continue;
    for (const method of Object.values(model)) method.mockReset();
  }
  db.$queryRaw.mockReset().mockResolvedValue([{ id: "team" }]);
  db.$transaction.mockReset().mockImplementation(async (work: (client: typeof db) => unknown) => work(db));
  db.server.findMany.mockImplementation(async ({ where }: { where?: { id?: { in?: string[] } } }) => (where?.id?.in ?? []).map((id) => endpoint(id)));
  for (const mock of Object.values(jobs)) mock.mockReset();
  jobs.enqueueJob.mockResolvedValue({ id: "job" });
  jobs.completeJob.mockResolvedValue({ count: 1 });
  lease.run.mockReset();
  createCommand.mockReset();
  cancelCommand.mockReset().mockResolvedValue({ id: "cmd", status: "CANCELLED" });
});

describe("S1-P2-3: a critical or denylisted command is approved knowingly, one at a time", () => {
  const pending = (extra: Row = {}) => ({
    id: "req", title: "Wipe", command: "rm -rf /", status: "PENDING_APPROVAL", requesterId: "author", riskLevel: "critical", teamId: "team",
    idempotencyKey: null, scheduledTaskRuns: [], ...extra,
  });
  const target = { id: "target", serverId: "a", server: { ...endpoint("a") } };

  it("classifies the acknowledgement from the stored level and from the command itself", () => {
    expect(commandRiskAckKind({ riskLevel: "low", command: "uptime" }, ["LINUX"])).toBeNull();
    expect(commandRiskAckKind({ riskLevel: "CRITICAL", command: "uptime" }, ["LINUX"])).toBe("critical");
    // Not stored as denylisted, and recorded as low: the command is read again.
    expect(commandRiskAckKind({ riskLevel: "low", command: "rm -rf /" }, ["LINUX"])).toBe("denylisted");
    expect(commandRiskAckKind({ riskLevel: null, command: "" }, [])).toBeNull();
    expect(reviewCommandSchema.parse({ commandRequestId: "req", approverId: "approver", approved: true, acknowledgeRisk: true }).acknowledgeRisk).toBe(true);
  });

  it("refuses to approve without the acknowledgement, before anything is written", async () => {
    db.commandRequest.findFirst.mockResolvedValue(pending());
    db.commandTarget.findMany.mockResolvedValue([target]);
    await expect(reviewCommandRequest({ commandRequestId: "req", approverId: "approver", approved: true }, approver)).rejects.toBeInstanceOf(BusinessError);
    // Recorded as low by an older classifier: the denylist still applies.
    db.commandRequest.findFirst.mockResolvedValue(pending({ riskLevel: "low" }));
    await expect(reviewCommandRequest({ commandRequestId: "req", approverId: "approver", approved: true }, approver)).rejects.toBeInstanceOf(BusinessError);
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.commandRequest.updateMany).not.toHaveBeenCalled();
  });

  it("approves with it, and rejects without needing it", async () => {
    db.commandRequest.findFirst.mockResolvedValue(pending());
    db.commandTarget.findMany.mockResolvedValue([target]);
    db.commandRequest.updateMany.mockResolvedValue({ count: 1 });
    db.executionLog.findMany.mockResolvedValue([]);
    db.commandRequest.findUniqueOrThrow.mockResolvedValue(pending({ status: "APPROVED" }));
    await reviewCommandRequest({ commandRequestId: "req", approverId: "approver", approved: true, acknowledgeRisk: true }, approver);
    expect(db.commandRequest.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "APPROVED", decisionSource: "REVIEWER" }) }));
    expect(db.commandApproval.create).toHaveBeenCalledWith({ data: expect.objectContaining({ commandRequestId: "req", approverId: "approver", approved: true }) });

    db.commandRequest.updateMany.mockClear();
    db.commandRequest.findUniqueOrThrow.mockResolvedValue(pending({ status: "REJECTED" }));
    await reviewCommandRequest({ commandRequestId: "req", approverId: "approver", approved: false }, approver);
    expect(db.commandRequest.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "REJECTED" }) }));
  });

  it("names the requests a batch must leave for individual review", async () => {
    db.commandRequest.findMany.mockResolvedValue([
      { id: "routine", teamId: "team", idempotencyKey: null, riskLevel: "low", command: "uptime", targets: [{ server: { operatingSystem: "LINUX" } }] },
      { id: "critical", teamId: "team", idempotencyKey: null, riskLevel: "critical", command: "uptime", targets: [] },
      { id: "denylisted", teamId: "team", idempotencyKey: null, riskLevel: "low", command: "rm -rf /", targets: [{ server: { operatingSystem: "LINUX" } }] },
    ]);
    const flagged = await listRequestsRequiringIndividualReview(["routine", "critical", "denylisted", "routine"], approver);
    expect([...flagged].sort()).toEqual(["critical", "denylisted"]);
    // Scoped like any read: an id outside the caller's customer is not looked at.
    expect(db.commandRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: { in: ["routine", "critical", "denylisted"] } }) }));
    expect(await listRequestsRequiringIndividualReview([], approver)).toEqual(new Set());
  });
});

describe("S1-P2-5: a request says why it waits", () => {
  it("derives the reason from the policy that applied, then the command's risk", () => {
    const waiting = { status: "PENDING_APPROVAL", decisionSource: null };
    expect(deriveApprovalReason({ ...waiting, effectivePolicy: "always", riskLevel: "low", denylisted: false })).toBe("policy_always");
    expect(deriveApprovalReason({ ...waiting, effectivePolicy: "high_risk", riskLevel: "critical", denylisted: true })).toBe("denylisted_command");
    expect(deriveApprovalReason({ ...waiting, effectivePolicy: "high_risk", riskLevel: "high", denylisted: false })).toBe("risk_high");
    expect(deriveApprovalReason({ ...waiting, effectivePolicy: "never", riskLevel: "low", denylisted: false })).toBe("unknown");
    expect(deriveApprovalReason({ ...waiting, effectivePolicy: null, riskLevel: "low", denylisted: true, recordedReason: "bogus" })).toBe("unknown");
    expect(deriveApprovalReason({ ...waiting, effectivePolicy: "always", riskLevel: "high", denylisted: false, recordedReason: "requested" })).toBe("requested");
    // A request that ran directly never waited.
    expect(deriveApprovalReason({ status: "COMPLETED", decisionSource: "POLICY_DIRECT", effectivePolicy: "never", riskLevel: "low", denylisted: false })).toBeNull();
    expect(deriveApprovalReason({ status: "COMPLETED", decisionSource: "REVIEWER", effectivePolicy: "always", riskLevel: "low", denylisted: false })).toBe("policy_always");
  });
});
