import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { createDeploymentRollbackRun, createDeploymentRunFromTemplate, previewDeploymentSubmission } from "@/lib/deployment/service";
import { BusinessError, ForbiddenError } from "@/lib/errors";
import { stopPlaybookRunWorkerForTests } from "@/lib/playbook/worker";

const bearer = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/bearer-token", async original => ({
  ...await original<typeof import("@/lib/auth/bearer-token")>(), verifiedBearerToken: bearer,
}));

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
  notifyCommandResult: vi.fn(async () => {}), notifyCommandPending: vi.fn(async () => {}), notifyScheduledTaskTrouble: vi.fn(async () => {}), createNotification: vi.fn(),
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
    expect(mine.targets).toEqual(launch.serverIds.map(id => ({ id, name: id, host: id + ".test", port: 22 })));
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

  it("pins the rendered template, rollback, targets, rollout and policy to the confirmation", async () => {
    const { previewVersion } = await previewDeploymentSubmission(launch, approver);
    const submit = (draft = launch) => createDeploymentRunFromTemplate({ ...draft, previewVersion }, approver);
    db.commandTemplate.findFirst.mockResolvedValueOnce({ ...template, command: "echo changed" });
    await expect(submit()).rejects.toMatchObject({ status: 409 });
    db.commandTemplate.findFirst.mockResolvedValueOnce({ ...template, rollbackCommand: "echo changed" });
    await expect(submit()).rejects.toMatchObject({ status: 409 });
    await expect(submit({ ...launch, serverIds: ["b", "a"] })).rejects.toMatchObject({ status: 409 });
    await expect(createDeploymentRunFromTemplate({ ...launch, previewVersion, rollout: { canaryFirst: true } }, approver))
      .rejects.toMatchObject({ status: 409 });
    policy.deploy = "never";
    await expect(submit()).rejects.toMatchObject({ status: 409 });
    expect(db.deploymentRun.create).not.toHaveBeenCalled();
    policy.deploy = "always";
    await submit();
    expect(createCommand).toHaveBeenCalledTimes(1);
  });

  it("keeps a pending dispatch and a linked receipt bound to the original canary and rollout", async () => {
    const request = { ...launch, idempotencyKey: "staged", rollout: { canaryFirst: true } };
    const original = await previewDeploymentSubmission(request, approver);
    await createDeploymentRunFromTemplate({ ...request, previewVersion: original.previewVersion }, approver);
    const [created] = db.deploymentRun.create.mock.calls[0]!;
    expect(created.data.dispatchFingerprint).toMatch(/^[a-f0-9]{64}$/);
    const reversed = { ...request, serverIds: ["b", "a"] };
    const fresh = await previewDeploymentSubmission(reversed, approver);
    db.deploymentRun.findFirst.mockResolvedValue({ ...created.data, id: "dep", commandRequestId: null });
    await expect(createDeploymentRunFromTemplate({ ...reversed, previewVersion: fresh.previewVersion }, approver))
      .rejects.toMatchObject({ status: 409 });
    const changed = { ...request, rollout: { stopOnFailure: true } };
    const revision = await previewDeploymentSubmission(changed, approver);
    await expect(createDeploymentRunFromTemplate({ ...changed, previewVersion: revision.previewVersion }, approver))
      .rejects.toMatchObject({ status: 409 });
    db.deploymentRun.findFirst.mockResolvedValue({
      ...created.data, id: "dep", dispatchFingerprint: null, commandRequestId: "cmd",
      commandRequest: { status: "APPROVED", canaryFirst: true, maxConcurrency: 5, stopOnFailure: false },
    });
    await expect(createDeploymentRunFromTemplate(changed, approver)).rejects.toMatchObject({ status: 409 });
    expect(createCommand).toHaveBeenCalledTimes(1);
  });

  it("applies a token's stricter review policy in preview and passes the verified session to the queue", async () => {
    policy.deploy = "never";
    bearer.mockImplementation(session => session === operator ? { approvalMode: "always" } : null);
    expect(await previewDeploymentSubmission(launch, operator)).toMatchObject({
      effectivePolicy: "always", requiresApproval: true, canSelfApprove: false,
    });
    await createDeploymentRunFromTemplate({ ...launch, requesterId: operator.userId }, operator);
    expect(createCommand.mock.calls[0]![1]).toBe(operator);
  });

  it("names a target that became unavailable between selection and submission", async () => {
    db.server.findMany.mockResolvedValueOnce([endpoint("a"), endpoint("b", { name: "Finance", onboardingStatus: "NEEDS_ATTENTION" })]);
    await expect(createDeploymentRunFromTemplate(launch, approver)).rejects.toThrow(/Finance/);
    expect(db.deploymentRun.create).not.toHaveBeenCalled();
    expect(createCommand).not.toHaveBeenCalled();
  });

  it("records the launcher's own approval with the command, and audits it", async () => {
    await createDeploymentRunFromTemplate({ ...launch, approval: { autoApprove: true } }, approver);
    const [input, , , , options] = createCommand.mock.calls[0]!;
    expect(input).toMatchObject({ command: expect.stringContaining("1.2.3"), serverIds: ["a", "b"], teamId: "team" });
    expect(options).toEqual({ origin: "DEPLOYMENT", submitterMayExecute: true, approveOnCreate: { approverId: "approver", decisionSource: "SELF_REVIEW" } });
    expect(audit.user).toHaveBeenCalledWith("approver", "command.approve", expect.objectContaining({ commandRequestId: "cmd", selfApprovedOnCreate: true, origin: "DEPLOYMENT" }), undefined, "team");
    expect(db.deploymentRun.update).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ commandRequestId: "cmd", status: "RUNNING" }) }));
  });

  it("leaves everyone else's deployment waiting, and refuses a self-approval that is not theirs to give", async () => {
    await createDeploymentRunFromTemplate({ ...launch, requesterId: "operator" }, operator);
    expect(createCommand.mock.calls[0]![4]).toEqual({ origin: "DEPLOYMENT", submitterMayExecute: true });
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
    expect(createCommand.mock.calls[0]![4]).toEqual({ origin: "DEPLOYMENT", submitterMayExecute: true });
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
    expect(createCommand.mock.calls[0]![4]).toEqual({ origin: "DEPLOYMENT_ROLLBACK", submitterMayExecute: true, approveOnCreate: { approverId: "approver", decisionSource: "SELF_REVIEW" } });

    // Not theirs to approve: refused before a rollback attempt is recorded.
    db.deploymentRollbackRun.create.mockClear();
    await expect(createDeploymentRollbackRun({ sourceRunId: "dep", requesterId: "operator", approval: { autoApprove: true } }, operator)).rejects.toBeInstanceOf(ForbiddenError);
    expect(db.deploymentRollbackRun.create).not.toHaveBeenCalled();
  });
});
