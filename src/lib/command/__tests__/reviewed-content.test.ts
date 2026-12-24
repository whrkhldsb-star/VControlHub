// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConflictError } from "@/lib/errors";
import { enqueueCommandExecutionJob } from "../execution-queue";
import { registerCommandOutcomeHooks } from "../outcome-hooks";
import { enqueueApprovedCommandExecution } from "../service-execution";
import { createCommandRequest, reviewCommandRequest } from "../service-requests";
import { commandContentSha256, CommandContentChangedError } from "../reviewed-content";

const { db, enqueue, notify } = vi.hoisted(() => ({
  db: {
    $transaction: vi.fn(), $queryRaw: vi.fn(),
    commandRequest: { findUnique: vi.fn(), findUniqueOrThrow: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn(), create: vi.fn() },
    commandTarget: { findMany: vi.fn(), updateMany: vi.fn() }, commandApproval: { create: vi.fn() },
    executionLog: { create: vi.fn() }, aiHostedAction: { findFirst: vi.fn(), findUnique: vi.fn() },
    scheduledTaskRun: { findUnique: vi.fn(async () => null) },
  },
  enqueue: vi.fn(), notify: vi.fn(async () => {}),
}));
vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("@/lib/job/service", () => ({ enqueueJob: enqueue }));
vi.mock("@/lib/auth/audit-log", () => ({ auditSystemAction: vi.fn() }));
vi.mock("@/lib/notification/service", () => ({ notifyCommandResult: notify }));
vi.mock("@/lib/notification/operation-task-events", () => ({ publishOperationTasksUpdated: vi.fn() }));
vi.mock("../output-masker-settings", () => ({ maskOutputAtRestFor: (value: unknown) => value }));

const content = { command: "hostname\n", serverIds: ["b", "a"], requesterId: "operator", teamId: "team",
  canaryFirst: true, stopOnFailure: true, maxConcurrency: 2 };
const review = { sha256: commandContentSha256(content, 65_000), executionTimeoutMs: 65_000 };
const targets = content.serverIds.map((serverId, dispatchOrder) => ({ serverId, dispatchOrder }));
const request = {
  ...content, id: "req", title: "Inspect", executionEpoch: 3, status: "APPROVED", idempotencyKey: "ai-hosted-action:card",
  policyEvidence: { reviewedCommand: review }, targets,
};
const queue = () => enqueueCommandExecutionJob({ commandRequestId: request.id });

// The initial metadata read always sees the original request. The locked reads may observe a later change.
function locked(delta: Record<string, unknown> = {}, ordered = content.serverIds, timeout = "65000") {
  db.$queryRaw.mockImplementation(async (template: TemplateStringsArray) => {
    const sql = template.join("?");
    if (sql.includes("FROM command_requests")) return [{ ...content, review, ...delta }];
    if (sql.includes("FROM command_targets")) return ordered.map((serverId, dispatchOrder) => ({ id: `t-${serverId}`, serverId, dispatchOrder }));
    if (sql.includes("FROM settings")) return [{ value: timeout }];
    throw new Error(`Unexpected SQL: ${sql}`);
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  db.$transaction.mockImplementation(async work => work(db));
  db.commandRequest.findUnique.mockResolvedValue(request);
  db.commandRequest.updateMany.mockResolvedValue({ count: 1 });
  db.commandTarget.updateMany.mockResolvedValue({ count: 2 });
  db.commandTarget.findMany.mockResolvedValue([]);
  db.aiHostedAction.findUnique.mockResolvedValue(null);
  locked();
});

describe("durable reviewed content", () => {
  it("uses the complete locked dispatch order and the same transaction as enqueue even after chat deletion", async () => {
    await queue();
    const sql = db.$queryRaw.mock.calls.map(([query]) => query.join("?"));
    expect(sql).toEqual([
      expect.stringMatching(/FROM command_requests .*FOR UPDATE/),
      expect.stringMatching(/FROM command_targets .*ORDER BY "dispatchOrder", id FOR SHARE/),
      expect.stringMatching(/FROM settings .*FOR SHARE/),
    ]);
    expect(db.$queryRaw.mock.calls.at(-1)?.[1]).toBe("runtime.commandExecutionTimeoutMs");
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      payload: expect.objectContaining({ commandRequestId: request.id, executionEpoch: 3 }), createdBy: "operator", teamId: "team",
    }), db);
    expect(db.aiHostedAction.findUnique).not.toHaveBeenCalled();
  });

  it.each([
    { command: content.command.trim() }, { requesterId: "other" }, { teamId: null }, { maxConcurrency: 3 },
    { canaryFirst: false }, { stopOnFailure: false }, { review: { ...review, executionTimeoutMs: 66_000 } },
    { review: { ...review, sha256: "a".repeat(64) } }, { review: null },
  ])("blocks a changed locked request: %j", async delta => {
    locked(delta);
    await expect(queue()).rejects.toBeInstanceOf(CommandContentChangedError);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each([{ ids: ["a", "b"] }, { ids: ["b", "c"] }, { ids: ["b"] }, { ids: ["b", "a", "c"] }])("blocks a changed target sequence $ids", async ({ ids }) => {
    locked({}, ids);
    await expect(queue()).rejects.toBeInstanceOf(CommandContentChangedError);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each(["65001", "invalid"])("does not substitute the current timeout (%s) for the reviewed one", async timeout => {
    locked({}, content.serverIds, timeout);
    await expect(queue()).rejects.toBeInstanceOf(CommandContentChangedError);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("does not treat a missing receipt as permission to execute an older command", async () => {
    db.commandRequest.findUnique.mockResolvedValue({ ...request, policyEvidence: null });
    locked({ review: null });
    db.aiHostedAction.findUnique.mockResolvedValueOnce({ actionType: "execute_command" });
    await expect(queue()).rejects.toBeInstanceOf(CommandContentChangedError);
    expect(enqueue).not.toHaveBeenCalled();
    db.aiHostedAction.findUnique.mockResolvedValueOnce({ actionType: "modify_config" });
    await queue();
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("refuses a reviewed request stripped of its hosted key", async () => {
    db.commandRequest.findUnique.mockResolvedValue({ ...request, idempotencyKey: null });
    await expect(queue()).rejects.toBeInstanceOf(CommandContentChangedError);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("rolls back a delayed approval before recording approvals or changing targets on mismatch", async () => {
    db.commandRequest.findFirst.mockResolvedValue({ ...request, status: "PENDING_APPROVAL", scheduledTaskRuns: [] });
    locked({ command: "date" });
    await expect(reviewCommandRequest({ commandRequestId: request.id, approverId: "reviewer", approved: true },
      { userId: "reviewer", roles: ["admin"], currentTeamId: "team" })).rejects.toBeInstanceOf(CommandContentChangedError);
    expect(db.commandTarget.updateMany).not.toHaveBeenCalled();
    expect(db.commandApproval.create).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("rejects replacing both the command and its receipt between the reviewer's read and the locked approval", async () => {
    db.commandRequest.findFirst.mockResolvedValue({ ...request, status: "PENDING_APPROVAL", scheduledTaskRuns: [] });
    const changed = { ...content, command: "date" };
    locked({ command: changed.command, review: { ...review, sha256: commandContentSha256(changed, review.executionTimeoutMs) } });
    await expect(reviewCommandRequest({ commandRequestId: request.id, approverId: "reviewer", approved: true },
      { userId: "reviewer", roles: ["admin"], currentTeamId: "team" })).rejects.toBeInstanceOf(CommandContentChangedError);
    expect(db.commandApproval.create).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("settles a deterministic refusal only while the request is still approved", async () => {
    const project = vi.fn().mockResolvedValue(true);
    registerCommandOutcomeHooks({ project, recover: vi.fn() });
    locked({ command: "date" });
    db.commandRequest.findUnique.mockResolvedValue({ ...request, targets: [{ status: "FAILED" }] });
    db.commandRequest.findUniqueOrThrow.mockResolvedValue({ ...request, status: "FAILED" });
    await expect(enqueueApprovedCommandExecution(request.id, "resume")).resolves.toBe(false);
    expect(db.commandRequest.updateMany.mock.calls[1]![0].where).toEqual({ id: request.id, status: "APPROVED" });
    expect(db.commandRequest.updateMany.mock.lastCall![0].data.status).toBe("FAILED");
    expect(notify).toHaveBeenCalledWith("operator", "Inspect", "failed", "team", request.id, false);
    expect(project).toHaveBeenCalledExactlyOnceWith(request.id);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("leaves a failed database read retryable", async () => {
    const outage = new Error("database unavailable");
    db.$queryRaw.mockRejectedValueOnce(outage);
    await expect(enqueueApprovedCommandExecution(request.id, "resume")).rejects.toBe(outage);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("replays only the same review without duplicating work", async () => {
    const replay = () => createCommandRequest({ ...content, title: request.title, submissionMode: "assistant",
      idempotencyKey: request.idempotencyKey }, null, undefined, undefined, { origin: "AI_CHAT", reviewedCommand: review });
    db.commandRequest.findFirst.mockResolvedValueOnce(request).mockResolvedValueOnce({ ...request, policyEvidence: null });
    db.commandTarget.findMany.mockResolvedValue(targets);
    await expect(replay()).resolves.toMatchObject({ id: request.id });
    await expect(replay()).rejects.toBeInstanceOf(ConflictError);
    expect(db.commandRequest.create).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });
});
