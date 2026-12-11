/**
 * Fable UX audit, Wave 2B: approvals, commands, deployments, playbooks and scheduled tasks.
 *
 * Each block names the finding it pins. The services run for real against a mocked database, so what is asserted
 * is the rule (who may approve what, what is written in which order), not a mock's return value.
 */
import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { changedPlaybookFields, stepSummaryText, type SerializedPlaybook } from "@/app/playbooks/playbook-types";
import type { SessionPayload } from "@/lib/auth/session";
import { hostedEndpointFingerprint } from "@/lib/ai/hosted-endpoint";
import { commandRiskAckKind } from "@/lib/command/risk-ack";
import { reviewCommandSchema } from "@/lib/command/schema";
import { deriveApprovalReason, listRequestsRequiringIndividualReview, reviewCommandRequest } from "@/lib/command/service-requests";
import { createDeploymentRollbackRun, createDeploymentRunFromTemplate, previewDeploymentSubmission } from "@/lib/deployment/service";
import { BusinessError, ConflictError, ForbiddenError, NotFoundError } from "@/lib/errors";
import { en as opsCopyEn, zh as opsCopyZh } from "@/lib/i18n/dictionaries/ops-hardening-api";
import { en as playbookCopyEn, zh as playbookCopyZh } from "@/lib/i18n/dictionaries/playbooks-page";
import { executePlaybookChain } from "@/lib/playbook/executor";
import { createPlaybookSchema, updatePlaybookSchema } from "@/lib/playbook/schema";
import { cancelPlaybookRun, createPlaybook, runPlaybook } from "@/lib/playbook/service";
import { dispatchDueCronPlaybook } from "@/lib/playbook/trigger-service";
import {
  assertValidPlaybookTriggerConfig, DEFAULT_PLAYBOOK_CRON_GRACE_MS, isStalePlaybookCronOccurrence, resolvePlaybookCronGraceMs,
} from "@/lib/playbook/trigger-utils";
import { PLAYBOOK_STEP_SUMMARY_CODES, TRIGGER_TYPES, type PlaybookStep } from "@/lib/playbook/types";
import { redactRunHistory } from "@/lib/playbook/webhook-result";
import {
  DEFAULT_PLAYBOOK_RUN_CONCURRENCY, resolvePlaybookRunConcurrency, runPlaybookRunWorkerOnce, stopPlaybookRunWorkerForTests,
} from "@/lib/playbook/worker";
import { isShortIntervalWithApproval, minCronIntervalMinutes } from "@/lib/scheduled-task/describe-cron";
import { listRecentScheduledTaskRuns, updateScheduledTask } from "@/lib/scheduled-task/service";
import {
  expireSupersededScheduledRequest, scheduledRequestStanding, supersedePendingScheduledRequests, SUPERSEDED_RUN_STATUS,
} from "@/lib/scheduled-task/supersede";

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
vi.mock("@/lib/audit/service", () => ({ auditUserAction: audit.user, auditSystemAction: audit.system }));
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
vi.mock("@/lib/ws/operation-task-events", () => ({ publishOperationTasksUpdated: vi.fn() }));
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
const commandStep: PlaybookStep = { id: "restart", name: "Restart", type: "run_command", config: { command: "systemctl restart app", serverIds: ["a"] }, retry: 0, timeoutSec: 60 };
const playbookRow = (extra: Row = {}) => ({
  id: "pb", name: "Restart app", description: null, triggerType: "manual", triggerConfig: {}, steps: [commandStep], chainRetry: 0, enabled: true,
  nextRunAt: null, lastTriggeredAt: null, metricMatchState: null, createdById: "operator", teamId: "team", createdAt: now, updatedAt: now, ...extra,
});
const runRow = (extra: Row = {}) => ({
  id: "run", playbookId: "pb", status: "running", dryRun: false, triggerContext: null, triggerKey: null, stepResults: [], executionState: { schemaVersion: 2, stepsSnapshot: [commandStep], actorId: "operator", chainRetry: 0 },
  errorMessage: null, startedAt: now, completedAt: null, createdById: "operator", teamId: "team", jobId: "job", createdAt: now, updatedAt: now, ...extra,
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

describe("S1-P1-8: a playbook can be manual-only, and a disabled one can be dry-run", () => {
  it("accepts a manual trigger with nothing to configure, and still asks a cron trigger for its expression", () => {
    expect(TRIGGER_TYPES).toContain("manual");
    const manual = createPlaybookSchema.parse({ name: "Restart app", triggerType: "manual", steps: [commandStep] });
    expect(manual.triggerConfig).toEqual({});
    expect(createPlaybookSchema.safeParse({ name: "Nightly", triggerType: "cron", steps: [commandStep] }).success).toBe(false);
    expect(createPlaybookSchema.safeParse({ name: "Nightly", triggerType: "cron", triggerConfig: { expression: "not a cron" }, steps: [commandStep] }).success).toBe(false);
    expect(() => assertValidPlaybookTriggerConfig("manual", {})).not.toThrow();
    expect(() => assertValidPlaybookTriggerConfig("cron", {})).toThrow();
    // The creation default must not ride along on every update: it would read as "the trigger changed".
    expect(updatePlaybookSchema.parse({ id: "pb", enabled: false })).not.toHaveProperty("triggerConfig");
  });

  it("saves a manual playbook with no schedule, for a manager who may not run playbooks", async () => {
    const manager: SessionPayload = { ...operator, permissions: operator.permissions!.filter((permission) => permission !== "playbook:run") };
    db.playbook.create.mockImplementation(async ({ data }: { data: Row }) => ({ ...playbookRow(), ...data, creator: null }));
    const input = createPlaybookSchema.parse({ name: "Restart app", triggerType: "manual", triggerConfig: {}, steps: [commandStep], enabled: true });
    await createPlaybook(input, manager.userId, manager);
    expect(db.playbook.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ triggerType: "manual", triggerConfig: {}, nextRunAt: null, enabled: true }),
    }));
    // An enabled cron playbook fires by itself as its owner: that still takes playbook:run.
    const cron = createPlaybookSchema.parse({ name: "Nightly", triggerType: "cron", triggerConfig: { expression: "0 3 * * *" }, steps: [commandStep], enabled: true });
    await expect(createPlaybook(cron, manager.userId, manager)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("dry-runs a disabled playbook but still refuses to run it for real", async () => {
    db.playbook.findFirst.mockResolvedValue(playbookRow({ enabled: false }));
    db.playbookRun.create.mockImplementation(async ({ data }: { data: Row }) => runRow({ ...data, status: "queued" }));
    db.playbookRun.update.mockImplementation(async ({ data }: { data: Row }) => runRow({ status: "queued", dryRun: true, ...data }));
    const run = await runPlaybook({ playbookId: "pb", dryRun: true, session: operator });
    expect(run.status).toBe("queued");
    expect(db.playbookRun.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ dryRun: true, status: "queued" }) }));
    expect(jobs.enqueueJob).toHaveBeenCalledTimes(1);

    db.playbookRun.create.mockClear();
    await expect(runPlaybook({ playbookId: "pb", dryRun: false, session: operator })).rejects.toBeInstanceOf(BusinessError);
    expect(db.playbookRun.create).not.toHaveBeenCalled();
  });

  it("does not report a manual playbook's leftover settings as a changed trigger", () => {
    const saved: SerializedPlaybook = {
      id: "pb", name: "Restart app", description: null, triggerType: "manual", triggerConfig: {}, steps: [commandStep as never],
      chainRetry: 0, enabled: true, nextRunAt: null, lastTriggeredAt: null, ownerActive: true, createdAt: now.toISOString(),
    };
    const fields = { name: saved.name, description: null, triggerType: "manual" as const, triggerConfig: {}, steps: saved.steps, chainRetry: 0, enabled: true };
    expect(changedPlaybookFields(saved, fields)).toEqual({});
    expect(changedPlaybookFields({ ...saved, triggerType: "cron", triggerConfig: { expression: "0 3 * * *" } }, fields)).toEqual({ triggerType: "manual", triggerConfig: {} });
  });
});

describe("S1-P2-12: a playbook run can be stopped, with its live command", () => {
  it("fences the run, cancels its job and its step's command, and marks the unfinished step", async () => {
    const running = { stepId: "restart", status: "running", startedAt: now.toISOString(), completedAt: "", summary: "", commandRequestId: "cmd-1" };
    db.playbookRun.findFirst.mockResolvedValueOnce(runRow()).mockResolvedValueOnce(runRow({ status: "cancelled", completedAt: now }));
    db.playbookRun.updateMany.mockResolvedValue({ count: 1 });
    db.playbookRun.findUnique.mockResolvedValue({ stepResults: [running] });
    db.job.updateMany.mockResolvedValue({ count: 1 });
    db.commandRequest.findMany.mockResolvedValue([{ id: "cmd-1" }]);

    const run = await cancelPlaybookRun({ playbookId: "pb", runId: "run", session: operator });

    expect(run.status).toBe("cancelled");
    // The status flip is a compare-and-swap on the states the executor writes under.
    expect(db.playbookRun.updateMany).toHaveBeenCalledWith({
      where: { id: "run", status: { in: ["queued", "running"] } },
      data: expect.objectContaining({ status: "cancelled", completedAt: expect.any(Date) }),
    });
    expect(db.playbookRun.update).toHaveBeenCalledWith({
      where: { id: "run" },
      data: { stepResults: [expect.objectContaining({ stepId: "restart", status: "skipped", summaryCode: "run_cancelled", commandRequestId: "cmd-1" })] },
    });
    expect(db.job.updateMany).toHaveBeenCalledWith({
      where: { id: "job", type: "playbook.run", status: { in: ["PENDING", "RUNNING"] } },
      data: expect.objectContaining({ status: "CANCELLED", leaseExpiresAt: null, workerId: null }),
    });
    // Found by the executor's idempotency key, so a command created a moment ago is stopped too.
    expect(db.commandRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { idempotencyKey: { startsWith: "playbook:run:step:" }, teamId: "team", status: { in: ["PENDING_APPROVAL", "APPROVED", "RUNNING"] } },
    }));
    expect(cancelCommand).toHaveBeenCalledWith(expect.objectContaining({ commandRequestId: "cmd-1", actorId: "operator" }));
    // The run was fenced before its command was cancelled: nothing can be dispatched in between.
    expect(db.playbookRun.updateMany.mock.invocationCallOrder[0]).toBeLessThan(cancelCommand.mock.invocationCallOrder[0]!);
    expect(audit.user).toHaveBeenCalledWith("operator", "playbook.run", expect.objectContaining({ runId: "run", status: "cancelled", cancelledCommandRequestIds: ["cmd-1"] }), "WARNING", "team");
  });

  it("answers a finished run with a conflict, an already cancelled one with itself, and a foreign one with not-found", async () => {
    db.playbookRun.findFirst.mockResolvedValue(runRow({ status: "completed" }));
    await expect(cancelPlaybookRun({ playbookId: "pb", runId: "run", session: operator })).rejects.toBeInstanceOf(ConflictError);
    db.playbookRun.findFirst.mockResolvedValue(runRow({ status: "cancelled" }));
    await expect(cancelPlaybookRun({ playbookId: "pb", runId: "run", session: operator })).resolves.toMatchObject({ status: "cancelled" });
    db.playbookRun.findFirst.mockResolvedValue(null);
    await expect(cancelPlaybookRun({ playbookId: "pb", runId: "run", session: operator })).rejects.toBeInstanceOf(NotFoundError);
    expect(db.playbookRun.updateMany).not.toHaveBeenCalled();
    expect(cancelCommand).not.toHaveBeenCalled();
  });

  it("reports a run the worker finished first as a conflict, not as a cancellation", async () => {
    db.playbookRun.findFirst.mockResolvedValueOnce(runRow()).mockResolvedValueOnce(runRow({ status: "completed" }));
    db.playbookRun.updateMany.mockResolvedValue({ count: 0 });
    await expect(cancelPlaybookRun({ playbookId: "pb", runId: "run", session: operator })).rejects.toBeInstanceOf(ConflictError);
    expect(db.job.updateMany).not.toHaveBeenCalled();
    expect(audit.user).not.toHaveBeenCalled();
  });
});

describe("S5-P2-10: step summaries are codes the page words itself", () => {
  const chain = (dryRun: boolean) => executePlaybookChain({ playbook: { id: "pb", steps: [commandStep] }, runId: "run", dryRun, requesterId: "operator", teamId: "team" });

  it("records what happened to a command step as a code, with the request it can be opened by", async () => {
    db.playbookRun.updateMany.mockResolvedValue({ count: 1 });
    createCommand.mockResolvedValue({ id: "cmd-9" });
    db.commandRequest.findUnique.mockResolvedValue({ status: "COMPLETED" });
    const done = await chain(false);
    expect(done.results).toEqual([expect.objectContaining({ stepId: "restart", status: "ok", summaryCode: "command_completed", commandRequestId: "cmd-9" })]);

    db.commandRequest.findUnique.mockResolvedValue({ status: "FAILED" });
    db.commandTarget.findMany.mockResolvedValue([]);
    const failed = await chain(false);
    expect(failed.results).toEqual([expect.objectContaining({ status: "failed", summaryCode: "command_failed", commandRequestId: "cmd-9" })]);

    const planned = await chain(true);
    expect(planned.results).toEqual([expect.objectContaining({ status: "dry_run", summaryCode: "dry_run" })]);
  });

  it("keeps a known code through the history projection and drops anything else", () => {
    const state = { schemaVersion: 2, stepsSnapshot: [commandStep] };
    const receipt = { stepId: "restart", status: "ok", startedAt: now.toISOString(), completedAt: now.toISOString(), summary: "command request cmd-9 completed", commandRequestId: "cmd-9" };
    const { stepResults } = redactRunHistory(state, [{ ...receipt, summaryCode: "command_completed" }, { ...receipt, summaryCode: "<script>" }], null, true);
    expect(stepResults[0]).toMatchObject({ summaryCode: "command_completed", commandRequestId: "cmd-9" });
    expect(stepResults[1]!.summaryCode).toBeUndefined();
  });

  it("has a sentence for every code in both languages, and falls back to the stored text without one", () => {
    for (const code of PLAYBOOK_STEP_SUMMARY_CODES) {
      expect(playbookCopyZh[`playbooksPage.stepSummary.${code}`], code).toBeTruthy();
      expect(playbookCopyEn[`playbooksPage.stepSummary.${code}`], code).toBeTruthy();
    }
    const t = (key: string, vars?: Record<string, string | number>) => (playbookCopyZh[key] ?? key).replace("{id}", String(vars?.id ?? ""));
    expect(stepSummaryText(t, { stepId: "restart", status: "ok", summary: "command request cmd-9 completed", summaryCode: "command_completed", commandRequestId: "cmd-9" }))
      .toBe("命令请求 cmd-9 执行完成");
    expect(stepSummaryText(t, { stepId: "restart", status: "ok", summary: "webhook step x POST example.test: HTTP 200" })).toBe("webhook step x POST example.test: HTTP 200");
  });
});

describe("S1-P2-12: playbook runs execute side by side, up to a bound", () => {
  it("reads the bound from the environment and ignores nonsense", () => {
    expect(resolvePlaybookRunConcurrency(undefined)).toBe(DEFAULT_PLAYBOOK_RUN_CONCURRENCY);
    expect(resolvePlaybookRunConcurrency("0")).toBe(DEFAULT_PLAYBOOK_RUN_CONCURRENCY);
    expect(resolvePlaybookRunConcurrency("two")).toBe(DEFAULT_PLAYBOOK_RUN_CONCURRENCY);
    expect(resolvePlaybookRunConcurrency("2")).toBe(2);
    expect(resolvePlaybookRunConcurrency("500")).toBe(16);
  });

  it("claims up to the bound in one tick, lets a later tick fill freed slots, and never exceeds it", async () => {
    const gates = new Map<string, (value: { status: "completed"; summary: string }) => void>();
    lease.run.mockImplementation((jobId: string) => new Promise((resolve) => { gates.set(jobId, resolve); }));
    const queue = ["j1", "j2", "j3"].map((id) => ({ id, payload: { runId: `run-${id}` }, attempts: 1, maxAttempts: 1 }));
    jobs.claimNextJob.mockImplementation(async () => queue.shift() ?? null);
    const flush = async () => { for (let turn = 0; turn < 10; turn += 1) await Promise.resolve(); };

    const first = runPlaybookRunWorkerOnce({ concurrency: 2 });
    await flush();
    // One slow playbook no longer holds the queue: two are in flight, the third waits for a slot.
    expect(jobs.claimNextJob).toHaveBeenCalledTimes(2);
    expect([...gates.keys()]).toEqual(["j1", "j2"]);

    // A tick while both slots are taken claims nothing.
    await expect(runPlaybookRunWorkerOnce({ concurrency: 2 })).resolves.toBe(false);
    expect(jobs.claimNextJob).toHaveBeenCalledTimes(2);

    gates.get("j1")!({ status: "completed", summary: "done" });
    await flush();
    const second = runPlaybookRunWorkerOnce({ concurrency: 2 });
    await flush();
    expect([...gates.keys()]).toEqual(["j1", "j2", "j3"]);

    gates.get("j2")!({ status: "completed", summary: "done" });
    gates.get("j3")!({ status: "completed", summary: "done" });
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    expect(jobs.completeJob.mock.calls.map(([jobId]) => jobId).sort()).toEqual(["j1", "j2", "j3"]);
  });
});

describe("Ops polish: a cron playbook missed by hours is not fired late", () => {
  const due = new Date("2026-12-08T03:00:00Z");
  const cronRow = (extra: Row = {}) => playbookRow({ triggerType: "cron", triggerConfig: { expression: "0 3 * * *" }, nextRunAt: due, teamId: null, ...extra });

  it("knows a stale occurrence from a recent one, with a configurable window", () => {
    expect(resolvePlaybookCronGraceMs(undefined)).toBe(DEFAULT_PLAYBOOK_CRON_GRACE_MS);
    expect(resolvePlaybookCronGraceMs("15")).toBe(15 * 60_000);
    expect(resolvePlaybookCronGraceMs("-5")).toBe(DEFAULT_PLAYBOOK_CRON_GRACE_MS);
    expect(isStalePlaybookCronOccurrence(due, new Date(due.getTime() + 10 * 60_000))).toBe(false);
    expect(isStalePlaybookCronOccurrence(due, new Date(due.getTime() + 6 * 60 * 60_000))).toBe(true);
  });

  it("runs a recent catch-up, skips a stale one (audited, schedule moved on), and parks an expression with no next date", async () => {
    db.playbook.findUnique.mockResolvedValue(cronRow());
    db.playbook.updateMany.mockResolvedValue({ count: 1 });
    db.playbookRun.findFirst.mockResolvedValue(null);
    db.playbookRun.create.mockImplementation(async ({ data }: { data: Row }) => runRow({ ...data, status: "queued" }));
    db.playbookRun.update.mockImplementation(async ({ data }: { data: Row }) => runRow({ status: "queued", ...data }));

    await expect(dispatchDueCronPlaybook({ playbookId: "pb", dueAt: due, now: new Date(due.getTime() + 5 * 60_000) }))
      .resolves.toEqual({ dispatched: true, advanced: true });
    expect(db.playbookRun.create).toHaveBeenCalledTimes(1);

    db.playbookRun.create.mockClear();
    audit.system.mockClear();
    const late = new Date(due.getTime() + 9 * 60 * 60_000);
    await expect(dispatchDueCronPlaybook({ playbookId: "pb", dueAt: due, now: late }))
      .resolves.toEqual({ dispatched: false, advanced: true, skippedStale: true });
    expect(db.playbookRun.create).not.toHaveBeenCalled();
    // The schedule still moves to its next time; it is only the missed run that does not happen.
    expect(db.playbook.updateMany).toHaveBeenLastCalledWith({
      where: { id: "pb", enabled: true, triggerType: "cron", nextRunAt: due, updatedAt: now },
      data: { nextRunAt: expect.any(Date) },
    });
    expect(audit.system).toHaveBeenCalledWith("playbook.trigger.cron", expect.objectContaining({ skipped: true, reason: "missed_beyond_grace", missedByMinutes: 540 }), "INFO", null);

    db.playbook.findUnique.mockResolvedValue(cronRow({ triggerConfig: { expression: "61 3 * * *" } }));
    await expect(dispatchDueCronPlaybook({ playbookId: "pb", dueAt: due, now: late }))
      .resolves.toEqual({ dispatched: false, advanced: false, invalidSchedule: true });
    expect(db.playbook.updateMany).toHaveBeenLastCalledWith({
      where: expect.objectContaining({ id: "pb", nextRunAt: due }),
      data: {
        nextRunAt: null,
        triggerConfig: { expression: "61 3 * * *", parkedCronExpression: "61 3 * * *" },
      },
    });
  });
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
    // Nothing in the policy asked for it: the submitter did, or may not execute directly.
    expect(deriveApprovalReason({ ...waiting, effectivePolicy: "never", riskLevel: "low", denylisted: false })).toBe("requested");
    // A request that ran directly never waited.
    expect(deriveApprovalReason({ status: "COMPLETED", decisionSource: "POLICY_DIRECT", effectivePolicy: "never", riskLevel: "low", denylisted: false })).toBeNull();
    expect(deriveApprovalReason({ status: "COMPLETED", decisionSource: "REVIEWER", effectivePolicy: "always", riskLevel: "low", denylisted: false })).toBe("policy_always");
  });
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
    await expect(scheduledRequestStanding("req")).resolves.toEqual({ state: "current" });
    db.scheduledTaskRun.findUnique.mockResolvedValue({ scheduledTaskId: "task", manual: true, dispatchedAt, status: "DISPATCHED" });
    await expect(scheduledRequestStanding("req")).resolves.toEqual({ state: "current" });
    db.scheduledTaskRun.findUnique.mockResolvedValue({ scheduledTaskId: "task", manual: false, dispatchedAt, status: "DISPATCHED" });
    db.scheduledTaskRun.findFirst.mockResolvedValue(null);
    await expect(scheduledRequestStanding("req")).resolves.toEqual({ state: "current" });
    db.scheduledTaskRun.findFirst.mockResolvedValue({ id: "newer" });
    await expect(scheduledRequestStanding("req")).resolves.toEqual({ state: "superseded", scheduledTaskId: "task", expire: true });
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

describe("S1-P2-6: deployments are previewed, staged, and approved by those who may approve their own", () => {
  const template = { id: "tmpl", name: "Release", command: "deploy --version {{version}}", rollbackCommand: "deploy --rollback", variables: ["version"], isBuiltin: true, createdById: null };
  const launch = { templateId: "tmpl", serverIds: ["a", "b"], variables: { version: "1.2.3" }, requesterId: "approver" };
  const accepted = (input: Row, status = "APPROVED") => ({
    id: "cmd", status, initiatedByType: "ASSISTANT", requesterId: input.requesterId, teamId: input.teamId ?? null, idempotencyKey: input.idempotencyKey,
    decisionSource: status === "APPROVED" ? "SELF_REVIEW" : null,
  });

  beforeEach(() => {
    db.commandTemplate.findFirst.mockResolvedValue(template);
    db.deploymentRun.findFirst.mockResolvedValue(null);
    db.deploymentRun.create.mockImplementation(async ({ data }: { data: Row }) => ({ id: "dep", ...data }));
    db.deploymentSnapshot.create.mockResolvedValue({ id: "snap" });
    db.deploymentRun.update.mockImplementation(async ({ data }: { data: Row }) => ({ id: "dep", teamId: "team", ...data }));
    createCommand.mockImplementation(async (input: Row, _session: unknown, _source: unknown, _record: unknown, options?: { approveOnCreate?: unknown }) =>
      accepted(input, options?.approveOnCreate ? "APPROVED" : "PENDING_APPROVAL"));
  });

  it("previews the rendered command, why it waits, and whether the caller may approve it", async () => {
    const mine = await previewDeploymentSubmission(launch, approver);
    expect(mine).toMatchObject({
      // Rendered as the launch renders it (the values travel as quoted arguments, never spliced into the text).
      renderedCommand: expect.stringContaining("1.2.3"), requiresApproval: true, reason: "policy_always", effectivePolicy: "always",
      canSelfApprove: true, requiresRiskAck: false, hasRollbackCommand: true, targetCount: 2,
    });
    // Holding execute but not approve: the deployment waits for someone else.
    expect(await previewDeploymentSubmission(launch, operator)).toMatchObject({ requiresApproval: true, canSelfApprove: false });
    // Approvers may self-review only where the platform says so.
    policy.commandSelfReview = "platform_admins";
    expect(await previewDeploymentSubmission(launch, approver)).toMatchObject({ canSelfApprove: false });
    // Nothing was created by looking.
    expect(db.deploymentRun.create).not.toHaveBeenCalled();
    expect(createCommand).not.toHaveBeenCalled();
  });

  it("records the launcher's own approval with the command, and audits it", async () => {
    await createDeploymentRunFromTemplate({ ...launch, approval: { autoApprove: true } }, approver);
    const [input, , , , options] = createCommand.mock.calls[0]!;
    expect(input).toMatchObject({ command: expect.stringContaining("1.2.3"), serverIds: ["a", "b"], teamId: "team" });
    expect(options).toEqual({ submitterMayExecute: true, approveOnCreate: { approverId: "approver", decisionSource: "SELF_REVIEW" } });
    expect(audit.user).toHaveBeenCalledWith("approver", "command.approve", expect.objectContaining({ commandRequestId: "cmd", selfApprovedOnCreate: true, origin: "DEPLOYMENT" }), undefined, "team");
    expect(db.deploymentRun.update).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ commandRequestId: "cmd", status: "RUNNING" }) }));
  });

  it("leaves everyone else's deployment waiting, and refuses a self-approval that is not theirs to give", async () => {
    await createDeploymentRunFromTemplate({ ...launch, requesterId: "operator" }, operator);
    expect(createCommand.mock.calls[0]![4]).toEqual({ submitterMayExecute: true });
    expect(db.deploymentRun.update).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "PENDING" }) }));

    createCommand.mockClear();
    db.deploymentRun.create.mockClear();
    await expect(createDeploymentRunFromTemplate({ ...launch, requesterId: "operator", approval: { autoApprove: true } }, operator)).rejects.toBeInstanceOf(ForbiddenError);
    // Refused before anything is recorded: no half-made run, no command.
    expect(db.deploymentRun.create).not.toHaveBeenCalled();
    expect(createCommand).not.toHaveBeenCalled();
  });

  it("takes the explicit acknowledgement to self-approve a critical deployment", async () => {
    db.commandTemplate.findFirst.mockResolvedValue({ ...template, command: "rm -rf /", variables: [], rollbackCommand: null });
    const critical = { ...launch, variables: {} };
    await expect(createDeploymentRunFromTemplate({ ...critical, approval: { autoApprove: true } }, approver)).rejects.toBeInstanceOf(BusinessError);
    expect(createCommand).not.toHaveBeenCalled();
    await createDeploymentRunFromTemplate({ ...critical, approval: { autoApprove: true, acknowledgeRisk: true } }, approver);
    expect(createCommand.mock.calls[0]![4]).toMatchObject({ approveOnCreate: { approverId: "approver" } });
    expect(await previewDeploymentSubmission(critical, approver)).toMatchObject({ requiresRiskAck: true, denylisted: true, hasRollbackCommand: false });
  });

  it("records no approval for a deployment the policy lets run directly", async () => {
    policy.deploy = "never";
    createCommand.mockImplementation(async (input: Row) => ({ ...accepted(input), decisionSource: "POLICY_DIRECT" }));
    await createDeploymentRunFromTemplate({ ...launch, approval: { autoApprove: true } }, approver);
    expect(createCommand.mock.calls[0]![4]).toEqual({ submitterMayExecute: true });
    expect(audit.user).not.toHaveBeenCalled();
  });

  it("stages a multi-server deployment and sends no rollout for a single target", async () => {
    const rollout = { canaryFirst: true, maxConcurrency: 2, stopOnFailure: true };
    await createDeploymentRunFromTemplate({ ...launch, rollout }, approver);
    expect(createCommand.mock.calls[0]![0]).toMatchObject({ serverIds: ["a", "b"], canaryFirst: true, maxConcurrency: 2, stopOnFailure: true });

    createCommand.mockClear();
    await createDeploymentRunFromTemplate({ ...launch, serverIds: ["a"], rollout }, approver);
    const single = createCommand.mock.calls[0]![0] as Row;
    expect(single).not.toHaveProperty("canaryFirst");
    expect(single).not.toHaveProperty("maxConcurrency");
    expect(single).not.toHaveProperty("stopOnFailure");
  });

  it("lets an emergency rollback start at once for someone who may approve their own requests", async () => {
    db.deploymentRun.findFirst.mockResolvedValue({
      id: "dep", status: "COMPLETED", teamId: "team", commandRequestId: null, commandRequest: null,
      snapshot: { id: "snap", templateName: "Release", rollbackCommand: "deploy --rollback", serverIds: ["a"], createdBy: "approver" }, template,
    });
    db.deploymentRollbackRun.findMany.mockResolvedValue([]);
    db.deploymentRollbackRun.create.mockResolvedValue({ id: "rb", createdBy: "approver", rollbackCommand: "deploy --rollback", serverIds: ["a"] });
    db.deploymentRollbackRun.update.mockImplementation(async ({ data }: { data: Row }) => ({ id: "rb", serverIds: ["a"], snapshot: { serverIds: ["a"] }, ...data }));

    const rollback = await createDeploymentRollbackRun({ sourceRunId: "dep", requesterId: "approver", approval: { autoApprove: true } }, approver);
    expect(rollback).toMatchObject({ commandRequestId: "cmd", status: "RUNNING" });
    expect(createCommand.mock.calls[0]![4]).toEqual({ submitterMayExecute: true, approveOnCreate: { approverId: "approver", decisionSource: "SELF_REVIEW" } });

    // Not theirs to approve: refused before a rollback attempt is recorded.
    db.deploymentRollbackRun.create.mockClear();
    await expect(createDeploymentRollbackRun({ sourceRunId: "dep", requesterId: "operator", approval: { autoApprove: true } }, operator)).rejects.toBeInstanceOf(ForbiddenError);
    expect(db.deploymentRollbackRun.create).not.toHaveBeenCalled();
  });
});

describe("Ops polish: server-written copy is in both languages", () => {
  it("has every new backend sentence in zh and en", () => {
    for (const key of [
      "backend.command.staleUnknownStderr", "backend.command.riskAckRequired", "backend.command.scheduledRequestSuperseded",
      "backend.scheduled-task.requestSuperseded", "backend.scheduled-task.skippedPreviousRunActive",
      "backend.playbook.runNotFound", "backend.playbook.runAlreadyFinished", "backend.playbook.runCancelFailed",
    ]) {
      expect(opsCopyZh[key], key).toBeTruthy();
      expect(opsCopyEn[key], key).toBeTruthy();
      expect(opsCopyZh[key]).not.toBe(opsCopyEn[key]);
    }
  });
});
