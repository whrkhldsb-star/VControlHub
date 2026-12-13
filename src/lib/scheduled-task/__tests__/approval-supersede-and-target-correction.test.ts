/**
 * Fable UX audit, Wave 2B: approvals, commands, deployments, playbooks and scheduled tasks.
 *
 * Each block names the finding it pins. The services run for real against a mocked database, so what is asserted
 * is the rule (who may approve what, what is written in which order), not a mock's return value.
 */
import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { expireSupersededScheduledRequest, hostedEndpointFingerprint, scheduledRequestStanding, SUPERSEDED_RUN_STATUS } from "@/lib/command";
import { reviewCommandRequest } from "@/lib/command/service-requests";
import { BusinessError, ConflictError } from "@/lib/errors";
import { stopPlaybookRunWorkerForTests } from "@/lib/playbook/worker";
import { isShortIntervalWithApproval, minCronIntervalMinutes } from "@/lib/scheduled-task/describe-cron";
import { listRecentScheduledTaskRuns, updateScheduledTask } from "@/lib/scheduled-task/service";
import { supersedePendingScheduledRequests } from "@/lib/scheduled-task/supersede";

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
const now = new Date("2026-12-08T08:00:00Z");
const tx = db as unknown as Prisma.TransactionClient;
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

describe("S1-P1-9: one open approval per schedule", () => {
  const dispatchedAt = new Date("2026-12-08T07:55:00Z");

  it("expires an unapproved request only if it is still waiting, and settles its run as superseded", async () => {
    db.commandRequest.updateMany.mockResolvedValue({ count: 1 });
    await expect(expireSupersededScheduledRequest(tx, "old", now)).resolves.toBe(true);
    expect(db.commandRequest.updateMany).toHaveBeenCalledWith({ where: { id: "old", status: "PENDING_APPROVAL" }, data: expect.objectContaining({ status: "CANCELLED" }) });
    expect(db.commandTarget.updateMany).toHaveBeenCalledWith({ where: { commandRequestId: "old", status: "PENDING_APPROVAL" }, data: expect.objectContaining({ status: "CANCELLED", finishedAt: now }) });
    // Neither a success nor a failure: it must not count towards "failed twice in a row".
    expect(db.scheduledTaskRun.updateMany).toHaveBeenCalledWith({ where: { commandRequestId: "old", status: "DISPATCHED" }, data: expect.objectContaining({ status: SUPERSEDED_RUN_STATUS, completedAt: now }) });

    // A reviewer approved it in the same moment: nothing is expired.
    db.commandRequest.updateMany.mockResolvedValue({ count: 0 });
    db.scheduledTaskRun.updateMany.mockClear();
    await expect(expireSupersededScheduledRequest(tx, "old", now)).resolves.toBe(false);
    expect(db.scheduledTaskRun.updateMany).not.toHaveBeenCalled();
  });

  it("supersedes the schedule's earlier unapproved occurrences, and leaves manual runs and the new request alone", async () => {
    db.scheduledTaskRun.findMany.mockResolvedValue([{ commandRequestId: "old-1" }, { commandRequestId: "old-2" }]);
    db.commandRequest.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    await expect(supersedePendingScheduledRequests(tx, "task", "new", now)).resolves.toEqual(["old-1"]);
    expect(db.scheduledTaskRun.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { scheduledTaskId: "task", manual: false, status: "DISPATCHED", commandRequestId: { not: "new" }, commandRequest: { status: "PENDING_APPROVAL" } },
    }));
  });

  it("tells the newest occurrence from a superseded one", async () => {
    db.scheduledTaskRun.findUnique.mockResolvedValue(null);
    await expect(scheduledRequestStanding(tx, "req")).resolves.toEqual({ state: "current" });
    db.scheduledTaskRun.findUnique.mockResolvedValue({ scheduledTaskId: "task", manual: true, dispatchedAt, status: "DISPATCHED" });
    await expect(scheduledRequestStanding(tx, "req")).resolves.toEqual({ state: "current" });
    db.scheduledTaskRun.findUnique.mockResolvedValue({ scheduledTaskId: "task", manual: false, dispatchedAt, status: "DISPATCHED" });
    db.scheduledTaskRun.findFirst.mockResolvedValue(null);
    await expect(scheduledRequestStanding(tx, "req")).resolves.toEqual({ state: "current" });
    db.scheduledTaskRun.findFirst.mockResolvedValue({ id: "newer" });
    await expect(scheduledRequestStanding(tx, "req")).resolves.toEqual({ state: "superseded", scheduledTaskId: "task", expire: true });
    expect(db.scheduledTaskRun.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({ where: { scheduledTaskId: "task", manual: false, dispatchedAt: { gt: dispatchedAt } } }));
  });

  it("refuses to approve a stale occurrence with a conflict, and expires it there and then", async () => {
    const stale = { id: "old", title: "Scheduled task: Cleanup", command: "df -h", status: "PENDING_APPROVAL", requesterId: "author", riskLevel: "low", teamId: "team", idempotencyKey: "scheduled-task:task:2026", scheduledTaskRuns: [] };
    db.commandRequest.findFirst.mockResolvedValue(stale);
    db.scheduledTaskRun.findUnique.mockResolvedValue({ scheduledTaskId: "task", manual: false, dispatchedAt, status: "DISPATCHED" });
    db.scheduledTaskRun.findFirst.mockResolvedValue({ id: "newer" });
    db.commandRequest.updateMany.mockResolvedValue({ count: 1 });
    await expect(reviewCommandRequest({ commandRequestId: "old", approverId: "approver", approved: true }, approver)).rejects.toBeInstanceOf(ConflictError);
    expect(db.commandRequest.updateMany).toHaveBeenCalledWith({ where: { id: "old", status: "PENDING_APPROVAL" }, data: expect.objectContaining({ status: "CANCELLED" }) });
    expect(db.commandApproval.create).not.toHaveBeenCalled();

    // Already expired by the worker: the reviewer is told why, not just "not pending".
    db.commandRequest.findFirst.mockResolvedValue({ ...stale, status: "CANCELLED" });
    db.scheduledTaskRun.findUnique.mockResolvedValue({ scheduledTaskId: "task", manual: false, dispatchedAt, status: SUPERSEDED_RUN_STATUS });
    await expect(reviewCommandRequest({ commandRequestId: "old", approverId: "approver", approved: true }, approver)).rejects.toBeInstanceOf(ConflictError);
    // A request cancelled for any other reason keeps the ordinary answer.
    db.scheduledTaskRun.findUnique.mockResolvedValue(null);
    await expect(reviewCommandRequest({ commandRequestId: "old", approverId: "approver", approved: true }, approver)).rejects.not.toBeInstanceOf(ConflictError);
  });

  it("warns about a short interval only together with per-run approval", () => {
    expect(minCronIntervalMinutes("*/5 * * * *")).toBe(5);
    expect(minCronIntervalMinutes("0,10 * * * *")).toBe(10);
    expect(minCronIntervalMinutes("0 * * * *")).toBe(60);
    expect(minCronIntervalMinutes("0 3 * * *")).toBe(24 * 60);
    expect(minCronIntervalMinutes("0 3 * * MON")).toBe(24 * 60);
    expect(minCronIntervalMinutes("@daily")).toBeNull();
    expect(isShortIntervalWithApproval({ scheduleType: "CRON", cronExpression: "*/5 * * * *", approvalRequired: true })).toBe(true);
    expect(isShortIntervalWithApproval({ scheduleType: "CRON", cronExpression: "*/15 * * * *", approvalRequired: true })).toBe(true);
    expect(isShortIntervalWithApproval({ scheduleType: "CRON", cronExpression: "*/5 * * * *", approvalRequired: false })).toBe(false);
    expect(isShortIntervalWithApproval({ scheduleType: "CRON", cronExpression: "*/30 * * * *", approvalRequired: true })).toBe(false);
    expect(isShortIntervalWithApproval({ scheduleType: "ONCE", cronExpression: "*/5 * * * *", approvalRequired: true })).toBe(false);
  });
});

describe("S1-P2-11: schedule cards list their runs, and an approver can correct an AI schedule's targets", () => {
  const aiTask = (extra: Row = {}) => ({
    id: "task", name: "Cleanup", cronExpression: "0 3 * * *", scheduleType: "CRON", runAt: null, command: "df -h", reason: null, plan: null,
    verificationCommand: null, rollbackCommand: null, approvalRequired: true, source: "AI", templateId: null, status: "ACTIVE", serverIds: ["a"],
    expectedOperatingSystem: "LINUX", expectedEndpointFingerprints: [hostedEndpointFingerprint(endpoint("a"))], definitionVersion: 1,
    createdById: "approver", lastRunAt: null, nextRunAt: now, claimedOccurrenceAt: null, lastResult: null, runCount: 0, teamId: "team", createdAt: now, updatedAt: now, ...extra,
  });

  it("re-freezes the endpoints when an approver changes the targets, instead of failing with 'endpoint changed'", async () => {
    db.scheduledTask.findFirst.mockResolvedValue(aiTask());
    db.scheduledTask.updateMany.mockResolvedValue({ count: 1 });
    await updateScheduledTask("task", { serverIds: ["b", "c"] }, approver);
    expect(db.scheduledTask.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        serverIds: ["b", "c"],
        // One fingerprint per ordered target, from the rows as they are now: what the next dispatch verifies.
        expectedEndpointFingerprints: [hostedEndpointFingerprint(endpoint("b")), hostedEndpointFingerprint(endpoint("c"))],
        definitionVersion: { increment: 1 },
      }),
    }));
  });

  it("still asks anyone who is not an approver for a new proposal, and refuses a target of another operating system", async () => {
    db.scheduledTask.findFirst.mockResolvedValue(aiTask({ createdById: "operator" }));
    await expect(updateScheduledTask("task", { serverIds: ["b"] }, operator)).rejects.toBeInstanceOf(BusinessError);
    expect(db.scheduledTask.updateMany).not.toHaveBeenCalled();

    db.scheduledTask.findFirst.mockResolvedValue(aiTask());
    db.server.findMany.mockImplementation(async ({ where }: { where?: { id?: { in?: string[] } } }) => (where?.id?.in ?? []).map((id) => endpoint(id, { operatingSystem: "WINDOWS", managementMode: "AGENT" })));
    await expect(updateScheduledTask("task", { serverIds: ["b"] }, approver)).rejects.toThrow(/WINDOWS/);
    expect(db.scheduledTask.updateMany).not.toHaveBeenCalled();
  });

  it("lists each task's latest runs with the command's live status while one is in flight", async () => {
    const run = (id: string, status: string, commandStatus: string) => ({ id, commandRequestId: `cmd-${id}`, status, manual: id === "manual", dispatchedAt: now, completedAt: null, commandRequest: { status: commandStatus } });
    db.scheduledTask.findMany.mockResolvedValue([{ id: "task", runs: [run("live", "DISPATCHED", "RUNNING"), run("expired", SUPERSEDED_RUN_STATUS, "CANCELLED"), run("manual", "COMPLETED", "COMPLETED")] }]);
    const runs = await listRecentScheduledTaskRuns(["task", "task"], operator);
    expect(runs.task!.map(({ commandRequestId, status, manual }) => ({ commandRequestId, status, manual }))).toEqual([
      { commandRequestId: "cmd-live", status: "RUNNING", manual: false },
      { commandRequestId: "cmd-expired", status: SUPERSEDED_RUN_STATUS, manual: false },
      { commandRequestId: "cmd-manual", status: "COMPLETED", manual: true },
    ]);
    expect(db.scheduledTask.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: { in: ["task"] } }) }));
    expect(await listRecentScheduledTaskRuns([], operator)).toEqual({});
  });
});
