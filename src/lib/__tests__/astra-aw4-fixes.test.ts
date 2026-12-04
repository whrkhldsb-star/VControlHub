import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCommandRequest } from "@/lib/command/service-requests";
import { maskOutputAtRestFor } from "@/lib/command/output-masker-settings";
import { maskCommandOutput } from "@/lib/command/output-masker";
import { DEFAULT_APPROVAL_POLICIES } from "@/lib/command/approval-policy";
import { decideAiAutoExecution } from "@/lib/ai/execution-mode";
import { createScheduledTask, recordTaskRun, updateScheduledTask } from "@/lib/scheduled-task/service";
import { selectPinnedKnownHostsLine } from "@/lib/ssh/known-hosts";
import { requireApprovedSshHostKey } from "@/lib/ssh/host-key";
import { renderDeploymentCommand } from "@/lib/deployment/variables";
import { dispatchDueScheduledTasks } from "@/lib/scheduled-task/worker";
import { serverCommandCounts } from "@/lib/server/service-profile-includes";
import { agentAttemptEpoch, agentAttemptId } from "@/lib/command/agent-attempt";
import { recoverStaleRunningCommandRequests } from "@/lib/command/service-recovery";
import { replacementJournal } from "@/lib/quick-service/service-lifecycle-install";

const { db, enqueue, scoped } = vi.hoisted(() => ({
  db: { server: { findMany: vi.fn() }, setting: { findUnique: vi.fn() }, scheduledTask: { findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn(), create: vi.fn() },
    commandRequest: { create: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), updateMany: vi.fn(), update: vi.fn() }, deploymentRollbackRun: { findMany: vi.fn() }, commandTarget: { groupBy: vi.fn(), findMany: vi.fn(), update: vi.fn() },
    serverAgentJob: { findMany: vi.fn() }, job: { findMany: vi.fn() }, executionLog: { create: vi.fn() }, $transaction: vi.fn() },
  enqueue: vi.fn(), scoped: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/command/service-execution", () => ({ enqueueApprovedCommandExecution: enqueue, cancelActiveCommandChild: vi.fn(), COMMAND_WORKER_ID: "test", getCommandRuntimeConfigValues: async () => ({ staleRunningAfterMs: 1000 }) }));
vi.mock("@/lib/command/approval-policy-settings", () => ({ getScopedApprovalPolicies: scoped }));
vi.mock("@/lib/auth/command-execution-authz", () => ({ assertRequesterMayExecuteCommand: async () => ({ ok: true }) }));
vi.mock("@/lib/api-token/authorization", () => ({ loadJobOwnerSession: async () => ({ userId: "editor", roles: [], permissions: ["command:execute"] }) }));
vi.mock("@/lib/notification/service", () => ({ notifyCommandPending: vi.fn(async () => {}), notifyCommandResult: vi.fn(async () => {}) }));
vi.mock("@/lib/ws/operation-task-events", () => ({ publishOperationTasksUpdated: vi.fn() }));

const session = { userId: "editor", currentTeamId: "team", roles: [], permissions: ["command:create", "command:approve"] as ("command:create" | "command:approve")[] };
const input = { id: "task", name: "check", command: "uptime", cronExpression: "* * * * *", serverIds: ["s"], approvalRequired: false };
const now = new Date();
beforeEach(() => {
  vi.resetAllMocks();
  enqueue.mockResolvedValue(true);
  db.$transaction.mockImplementation(work => work(db));
  db.commandRequest.create.mockImplementation(({ data }) => ({ ...data, id: "request", targets: [] }));
  db.server.findMany.mockResolvedValue([{ id: "s", enabled: true, managementMode: "DIRECT", hostKeySha256: "pin", connectionType: "SSH_KEY", sshKeyId: "key", operatingSystem: "LINUX", teamId: "team", policyTags: [] }]);
});

describe("scheduled dispatch", () => {
  it("refuses an unattended create or transition by an approver without execute", async () => {
    db.scheduledTask.findFirst.mockResolvedValue({ ...input, createdById: session.userId, approvalRequired: true, teamId: "team" });
    await expect(createScheduledTask(input, session)).rejects.toMatchObject({ status: 403 });
    await expect(updateScheduledTask(input.id, { approvalRequired: false }, session)).rejects.toMatchObject({ status: 403 });
    expect(db.scheduledTask.create).not.toHaveBeenCalled();
    expect(db.scheduledTask.updateMany).not.toHaveBeenCalled();
  });

  it.each([["always", "never", true], ["inherit", "always", true], ["inherit", "never", false]] as const)("uses the locked AI provenance for %s/%s", async (ai, command, review) => {
    const policies = { ...DEFAULT_APPROVAL_POLICIES, aiCommandApprovalPolicy: ai, commandApprovalPolicy: command };
    scoped.mockResolvedValue({ platform: policies, policies, matchedRules: [], perTarget: [] });
    const result = await createCommandRequest({ title: "scheduled run", command: "uptime", submissionMode: "user", serverIds: ["s"], requesterId: "editor", teamId: "team", approvalRequired: false }, undefined, undefined, undefined,
      { origin: "SCHEDULED_TASK", scheduledTaskGuard: async () => ({ aiSchedule: true, approvalRequired: false }) });
    expect(result.requiresApproval).toBe(review);
    expect(db.commandRequest.create.mock.lastCall![0].data).toMatchObject({ origin: "SCHEDULED_TASK", status: review ? "PENDING_APPROVAL" : "APPROVED", policyEvidence: { effectivePolicy: ai === "inherit" ? command : ai } });
  });

  it("does not consume a one-off after an unclassified lookup failure", async () => {
    db.scheduledTask.findMany.mockResolvedValue([{ ...input, createdById: "editor", updatedAt: now, nextRunAt: now, definitionVersion: 2, teamId: "team", scheduleType: "ONCE" }]);
    db.server.findMany.mockRejectedValue(new Error("read replica unavailable"));
    await expect(dispatchDueScheduledTasks("test")).resolves.toEqual({ dispatched: 0 });
    expect(db.scheduledTask.updateMany).not.toHaveBeenCalled();
  });

  it("cannot disable an edited one-off while settling the prior definition's failure", async () => {
    db.scheduledTask.findUnique.mockResolvedValue({ scheduleType: "ONCE", definitionVersion: 3 });
    db.scheduledTask.updateMany.mockResolvedValue({ count: 0 });
    await recordTaskRun("task", "old failure", "failed", { nextRunAt: now, claimedOccurrenceAt: null, definitionVersion: 2 });
    expect(db.scheduledTask.updateMany).toHaveBeenCalledExactlyOnceWith({ where: { id: "task", status: "ACTIVE", nextRunAt: now, claimedOccurrenceAt: null, definitionVersion: 2 }, data: expect.objectContaining({ status: "DISABLED" }) });
  });
});

describe("visibility and execution evidence", () => {
  it("second Agent recovery keeps the actual result when the previous attempt was never claimed", async () => {
    const target = { id: "t", status: "RUNNING", outcomeUnknown: true, executionChannel: "AGENT" };
    db.commandRequest.findMany.mockResolvedValue([{ id: "r", status: "RUNNING", workerId: null, workerHeartbeatAt: null, targets: [target], executionEpoch: 1 }]);
    db.job.findMany.mockResolvedValue([]);
    db.commandRequest.updateMany.mockResolvedValue({ count: 1 });
    db.commandTarget.findMany.mockResolvedValue([target]);
    db.serverAgentJob.findMany.mockResolvedValueOnce([{ id: agentAttemptId(0, "t") }]).mockResolvedValue([
      { id: agentAttemptId(0, "t"), commandTargetId: "t", status: "CANCELLED", claimedAt: null, completedAt: now, exitCode: 130 },
      { id: agentAttemptId(1, "t"), commandTargetId: "t", status: "COMPLETED", claimedAt: now, completedAt: now, exitCode: 0, stdout: "done" },
    ]);
    await recoverStaleRunningCommandRequests();
    expect(db.commandTarget.update).toHaveBeenCalledExactlyOnceWith({ where: { id: "t" }, data: expect.objectContaining({ status: "COMPLETED", stdout: "done", outcomeUnknown: false }) });
    expect(db.commandRequest.update).toHaveBeenCalledWith({ where: { id: "r" }, data: expect.objectContaining({ status: "COMPLETED" }) });
  });
  it("hides only a command-derived title from the rollback starter; the snapshot author retains it", async () => {
    const commandRequest = { id: "cmd", origin: "DEPLOYMENT_ROLLBACK" as const, title: "restore", command: "restore --private", requesterId: "starter" };
    db.deploymentRollbackRun.findMany.mockResolvedValue([{ commandRequestId: "cmd", snapshot: { createdBy: "author" } }]);
    db.commandTarget.groupBy.mockResolvedValue([]);
    const rows = [{ id: "s", teamId: "team", commandTargets: [{ commandRequest }, { commandRequest: { ...commandRequest, id: "other", title: "Maintenance" } }] }];
    for (const [userId, hidden] of [["starter", ["cmd"]], ["author", []]] as const) {
      const counts = await serverCommandCounts(rows, { userId, roles: ["viewer"] });
      expect(Array.from(counts.get("s")!.hiddenTitles)).toEqual(hidden);
    }
  });
  it.each(["SECRET_TOKEN=", "app_secret_token: '", "Secret_Token = \""])("masks %s at rest and on read", async assignment => {
    const text = `reason ${assignment}private-value`;
    const stored = await maskOutputAtRestFor({ stdout: text, stderr: text });
    expect(stored.stdout).toBe(maskCommandOutput(text));
    expect(stored.stderr).not.toContain("private-value");
  });
  it("onboards a legacy hex pin and accepts exactly that digest in CLI dispatch", async () => {
    const algo = Buffer.from("ssh-ed25519");
    const blob = Buffer.concat([Buffer.from([0, 0, 0, algo.length]), algo, Buffer.alloc(36, 1)]);
    const hash = createHash("sha256").update(blob).digest();
    const hex = hash.toString("hex").toUpperCase();
    const line = `host ssh-ed25519 ${blob.toString("base64")}`;
    const pin = await requireApprovedSshHostKey({ ssh: { host: "host", port: 22, username: "user" }, approvedHostKeySha256: hex });
    expect(pin).toBe(`SHA256:${hash.toString("base64url").replaceAll("-", "+").replaceAll("_", "/")}`);
    expect(selectPinnedKnownHostsLine(line, hex)).toBe(line);
    expect(() => selectPinnedKnownHostsLine(line, "ff".repeat(32))).toThrow();
  });
  it("does not carry a comment's apostrophe into the next placeholder's quote context", () => {
    const command = renderDeploymentCommand("# operator's note\nprintf '%s' {{value}}", { value: "two words" });
    expect(command).toContain('"${VCH_DEPLOY_VALUE_1}"');
    expect(command.endsWith("'two words'")).toBe(true);
  });
  it("separates Agent attempts and parses replacement journals without accepting arbitrary container names", () => {
    expect(agentAttemptId(1, "target")).not.toBe(agentAttemptId(2, "target"));
    expect(agentAttemptEpoch(agentAttemptId(1, "target"))).toBe(1);
    const backup = "a".repeat(64), install = "00000000-0000-4000-8000-000000000001";
    expect(replacementJournal(`replacement:v1:replacing:${install}:${backup}`)).toEqual({ phase: "replacing", installId: install, previousId: backup });
    expect(replacementJournal(`replacement:v1:replacing:${install}:some-name`)).toBeNull();
  });
  it("keeps an entitled low-risk FULL_AUTO action inline but does not override mandatory review", () => {
    const request = { effectiveMode: "FULL_AUTO", actionType: "execute_command", effectiveRisk: "low", denylisted: false, policies: DEFAULT_APPROVAL_POLICIES, submitterMayExecute: true, targetServerId: "s", pinnedServerIds: ["s"], hasSelectedCustomer: true, mutatingStepsThisTurn: 0 } as const;
    expect(decideAiAutoExecution(request)).toEqual({ autoRun: true, decisionSource: "AI_MODE_FULL_AUTO" });
    expect(decideAiAutoExecution({ ...request, policies: { ...request.policies, aiCommandApprovalPolicy: "always" } }).autoRun).toBe(false);
  });

  it("UX-1: honors guarded AI_MODE_FULL_AUTO for high-risk and default critical commands without creating PENDING_APPROVAL", async () => {
    const policies = { ...DEFAULT_APPROVAL_POLICIES };
    scoped.mockResolvedValue({ platform: policies, policies, matchedRules: [], perTarget: [] });
    const fullAutoSession = {
      userId: "admin-1",
      currentTeamId: "team",
      roles: ["admin"] as ["admin"],
      permissions: ["ai:chat", "ai:action:full-auto", "command:create", "command:execute"] as ("ai:chat" | "ai:action:full-auto" | "command:create" | "command:execute")[],
    };
    const guard = vi.fn(async () => {});

    // High-risk command under default aiCommandApprovalPolicy="high_risk" commits APPROVED directly in FULL_AUTO
    const highResult = await createCommandRequest(
      { title: "Restart nginx", command: "systemctl restart nginx", submissionMode: "assistant", serverIds: ["s"], requesterId: "admin-1", teamId: "team", approvalRequired: false },
      fullAutoSession,
      undefined,
      guard,
      { origin: "AI_CHAT", decisionSource: "AI_MODE_FULL_AUTO" },
    );
    expect(highResult.requiresApproval).toBe(false);
    expect(db.commandRequest.create.mock.lastCall![0].data).toMatchObject({ status: "APPROVED", decisionSource: "AI_MODE_FULL_AUTO" });

    // Denylisted catastrophic commands (e.g. reboot) ALWAYS require approval even under FULL_AUTO
    const denylistedResult = await createCommandRequest(
      { title: "Restart host", command: "reboot", submissionMode: "assistant", serverIds: ["s"], requesterId: "admin-1", teamId: "team", approvalRequired: false },
      fullAutoSession,
      undefined,
      guard,
      { origin: "AI_CHAT", decisionSource: "AI_MODE_FULL_AUTO" },
    );
    expect(denylistedResult.requiresApproval).toBe(true);

    // Fails closed if missing transaction guard, non-admin (cannot hold platform-only ai:action:full-auto), or explicit policy overrides forbid it
    const noGuard = await createCommandRequest(
      { title: "Restart nginx", command: "systemctl restart nginx", submissionMode: "assistant", serverIds: ["s"], requesterId: "admin-1", teamId: "team", approvalRequired: false },
      fullAutoSession,
      undefined,
      undefined,
      { origin: "AI_CHAT", decisionSource: "AI_MODE_FULL_AUTO" },
    );
    expect(noGuard.requiresApproval).toBe(true);

    const nonAdmin = await createCommandRequest(
      { title: "Restart nginx", command: "systemctl restart nginx", submissionMode: "assistant", serverIds: ["s"], requesterId: "operator-1", teamId: "team", approvalRequired: false },
      { ...fullAutoSession, userId: "operator-1", roles: [] },
      undefined,
      guard,
      { origin: "AI_CHAT", decisionSource: "AI_MODE_FULL_AUTO" },
    );
    expect(nonAdmin.requiresApproval).toBe(true);

    // Default aiFullAutoAllowCritical=true permits non-denylisted critical actions in FULL_AUTO unless explicitly disabled
    expect(decideAiAutoExecution({
      effectiveMode: "FULL_AUTO", actionType: "execute_command", effectiveRisk: "critical", denylisted: false,
      policies, submitterMayExecute: true, targetServerId: "s", pinnedServerIds: [], hasSelectedCustomer: true, mutatingStepsThisTurn: 0,
    })).toEqual({ autoRun: true, decisionSource: "AI_MODE_FULL_AUTO" });
    expect(decideAiAutoExecution({
      effectiveMode: "FULL_AUTO", actionType: "execute_command", effectiveRisk: "critical", denylisted: false,
      policies: { ...policies, aiFullAutoAllowCritical: false }, submitterMayExecute: true, targetServerId: "s", pinnedServerIds: [], hasSelectedCustomer: true, mutatingStepsThisTurn: 0,
    })).toEqual({ autoRun: false, reason: "critical_requires_confirm" });

    // Single-server FULL_AUTO works in all-customers admin view without requiring manual pins; multi-target still requires scope/pins
    expect(decideAiAutoExecution({
      effectiveMode: "FULL_AUTO", actionType: "execute_command", effectiveRisk: "high", denylisted: false,
      policies, submitterMayExecute: true, targetServerId: "s", pinnedServerIds: [], hasSelectedCustomer: false, mutatingStepsThisTurn: 0,
    })).toEqual({ autoRun: true, decisionSource: "AI_MODE_FULL_AUTO" });
    expect(decideAiAutoExecution({
      effectiveMode: "FULL_AUTO", actionType: "execute_command", effectiveRisk: "high", denylisted: false,
      policies, submitterMayExecute: true, targetServerId: "s1", targetServerIds: ["s1", "s2"], rollout: { canaryFirst: true, stopOnFailure: false },
      pinnedServerIds: [], hasSelectedCustomer: false, mutatingStepsThisTurn: 0,
    })).toEqual({ autoRun: false, reason: "full_auto_requires_customer_or_pins" });
  });
});
