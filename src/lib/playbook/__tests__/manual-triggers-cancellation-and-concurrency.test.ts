import { beforeEach, describe, expect, it, vi } from "vitest";

import { changedPlaybookFields, stepSummaryText, type SerializedPlaybook } from "@/app/playbooks/playbook-types";
import type { SessionPayload } from "@/lib/auth/session";
import { BusinessError, ConflictError, ForbiddenError, NotFoundError } from "@/lib/errors";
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
const operator: SessionPayload = {
  userId: "operator", username: "operator", roles: [], currentTeamId: "team", mustChangePassword: false,
  permissions: ["server:read", "server:ssh", "command:read", "command:create", "command:execute", "deploy:read", "deploy:run", "playbook:read", "playbook:manage", "playbook:run"],
};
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
    lease.run.mockImplementation((jobId: string) => new Promise(resolve => {
      gates.set(jobId, result => resolve({ result }));
    }));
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
    expect(jobs.completeJob).toHaveBeenCalledWith("j1", expect.any(String), { status: "completed", summary: "done" }, 1);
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
