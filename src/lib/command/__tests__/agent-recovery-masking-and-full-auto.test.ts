import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCommandRequest } from "@/lib/command/service-requests";
import { maskOutputAtRestFor } from "@/lib/command/output-masker-settings";
import { maskCommandOutput } from "@/lib/command/output-masker";
import { DEFAULT_APPROVAL_POLICIES } from "@/lib/settings/command-policy";
import { decideAiAutoExecution } from "@/lib/ai/execution-mode";
import { serverCommandCounts } from "@/lib/server/service-profile-includes";
import { agentAttemptEpoch, agentAttemptId } from "@/lib/command/agent-attempt";
import { recoverStaleRunningCommandRequests } from "@/lib/command/service-recovery";
import { replacementJournal } from "@/lib/quick-service/service-lifecycle-install";

const { db, enqueue, scoped } = vi.hoisted(() => ({
  db: { server: { findMany: vi.fn() }, setting: { findUnique: vi.fn() }, scheduledTask: { findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn(), create: vi.fn() },
    commandRequest: { create: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), updateMany: vi.fn(), update: vi.fn() }, deploymentRollbackRun: { findMany: vi.fn() }, commandTarget: { groupBy: vi.fn(), findMany: vi.fn(), update: vi.fn() },
    serverAgentJob: { findMany: vi.fn() }, job: { findMany: vi.fn() }, executionLog: { create: vi.fn() }, $transaction: vi.fn(),
    $queryRaw: vi.fn(async () => []) },
  enqueue: vi.fn(), scoped: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/command/service-execution", () => ({ enqueueApprovedCommandExecution: enqueue, cancelActiveCommandChild: vi.fn(), COMMAND_WORKER_ID: "test", getCommandRuntimeConfigValues: async () => ({ staleRunningAfterMs: 1000 }) }));
vi.mock("@/lib/command/approval-policy-settings", () => ({ getScopedApprovalPolicies: scoped }));
vi.mock("@/lib/auth/command-execution-authz", () => ({ assertRequesterMayExecuteCommand: async () => ({ ok: true }) }));
vi.mock("@/lib/auth/owner-session", () => ({
  loadJobOwnerSession: async () => ({ userId: "editor", roles: [], permissions: ["command:execute"] }),
}));
vi.mock("@/lib/notification/service", () => ({ notifyCommandPending: vi.fn(async () => {}), notifyCommandResult: vi.fn(async () => {}) }));
vi.mock("@/lib/notification/operation-task-events", () => ({ publishOperationTasksUpdated: vi.fn() }));
const now = new Date();
beforeEach(() => {
  vi.resetAllMocks();
  enqueue.mockResolvedValue(true);
  db.$transaction.mockImplementation(work => work(db));
  db.commandRequest.create.mockImplementation(({ data }) => ({ ...data, id: "request", targets: [] }));
  db.server.findMany.mockResolvedValue([{ id: "s", enabled: true, managementMode: "DIRECT", hostKeySha256: "pin", connectionType: "SSH_KEY", sshKeyId: "key", operatingSystem: "LINUX", teamId: "team", policyTags: [] }]);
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
  it("separates Agent attempts and parses replacement journals without accepting arbitrary container names", () => {
    expect(agentAttemptId(1, "target")).not.toBe(agentAttemptId(2, "target"));
    expect(agentAttemptEpoch(agentAttemptId(1, "target"))).toBe(1);
    const backup = "a".repeat(64), install = "00000000-0000-4000-8000-000000000001";
    expect(replacementJournal(`replacement:v2:replacing:${install}:${backup}:running`)).toEqual({ phase: "replacing", installId: install, previousId: backup, previousState: "running" });
    expect(replacementJournal(`replacement:v2:replacing:${install}:some-name:running`)).toBeNull();
    // A journal of a release before 2026-12-03 names no previous state; the upgrade completes it.
    expect(replacementJournal(`replacement:v1:replacing:${install}:${backup}`)).toBeNull();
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
      { title: "Remove the old release", command: "rm -rf /srv/app/old", submissionMode: "assistant", serverIds: ["s"], requesterId: "admin-1", teamId: "team", approvalRequired: false },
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
      { title: "Remove the old release", command: "rm -rf /srv/app/old", submissionMode: "assistant", serverIds: ["s"], requesterId: "admin-1", teamId: "team", approvalRequired: false },
      fullAutoSession,
      undefined,
      undefined,
      { origin: "AI_CHAT", decisionSource: "AI_MODE_FULL_AUTO" },
    );
    expect(noGuard.requiresApproval).toBe(true);

    const nonAdmin = await createCommandRequest(
      { title: "Remove the old release", command: "rm -rf /srv/app/old", submissionMode: "assistant", serverIds: ["s"], requesterId: "operator-1", teamId: "team", approvalRequired: false },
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
