import { beforeEach, expect, it, vi } from "vitest";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { registerCommandOutcomeHandler } from "../outcome-hooks";
import { executeTargets } from "../service-execution";
import { recoverStaleRunningCommandRequests } from "../service-recovery";
import { commandContentSha256, CommandContentChangedError } from "../reviewed-content";

const mocks = vi.hoisted(() => ({
  db: {
    $executeRaw: vi.fn(), $queryRaw: vi.fn(),
    $transaction: vi.fn(), commandRequest: { findUnique: vi.fn(), findMany: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    commandTarget: { findUnique: vi.fn(), findMany: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    job: { findMany: vi.fn() }, serverAgentJob: { findMany: vi.fn() }, executionLog: { create: vi.fn() },
  },
  agent: vi.fn(), authorize: vi.fn(), enqueue: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: mocks.db }));
vi.mock("../agent-dispatch", () => ({ executeCommandWithAgent: mocks.agent }));
vi.mock("@/lib/auth/command-execution-authz", () => ({ assertRequesterMayExecuteCommand: mocks.authorize }));
vi.mock("../execution-queue", () => ({ COMMAND_EXECUTION_JOB_TYPE: "command", enqueueCommandExecutionJob: mocks.enqueue }));
vi.mock("../service-ssh", () => ({ getCommandRuntimeConfigValues: () => ({ staleRunningAfterMs: 1000, executionTimeoutMs: 1000 }), executeCommandOverSsh: vi.fn(), setPasswordExecutorMode: vi.fn() }));
vi.mock("../output-masker-settings", () => ({ maskOutputAtRestFor: (fields: unknown) => fields }));
vi.mock("../cancellation", () => ({ monitorCommandCancellation: () => () => {}, CommandCancellationStateUnknownError: Error }));
vi.mock("@/lib/notification/operation-task-events", () => ({ publishOperationTasksUpdated: vi.fn() }));

const result = (exitCode: number, outcomeUnknown = false) => ({ exitCode, outcomeUnknown, cancelled: false, stdout: "", stderr: "" });
beforeEach(() => { vi.resetAllMocks(); });

// In-memory persistence applies the worker's ID/status/epoch predicates. Transport
// promises stay pending until the test releases an individual target.
function fixture(count: number, rollout: { canaryFirst?: boolean; maxConcurrency?: number; stopOnFailure?: boolean } = {}) {
  const targets = Array.from({ length: count }, (_, i) => ({
    id: `t${i}`, dispatchOrder: i, status: "APPROVED", skipReason: null, outcomeUnknown: false, startedAt: null,
    executionChannel: null as string | null, sshDispatchedAt: null, exitCode: null,
    server: { id: `s${i}`, name: `server-${i}`, managementMode: "AGENT", operatingSystem: "WINDOWS" },
    commandRequest: { command: "hostname", title: "Inspect" },
  }));
  const req = { id: "req", status: "RUNNING", executionEpoch: 0, haltReason: null, targets,
    workerId: "old", workerHeartbeatAt: new Date(0), requesterId: "owner", approvals: [], executionLogs: [],
    canaryFirst: false, maxConcurrency: 2, stopOnFailure: false, ...rollout };
  const db = mocks.db;
  db.$queryRaw.mockResolvedValue([]);
  db.$transaction.mockImplementation(fn => fn(db));
  db.commandRequest.findUnique.mockImplementation(() => structuredClone(req));
  db.commandRequest.findMany.mockImplementation(() => [structuredClone(req)]);
  db.commandRequest.updateMany.mockImplementation(({ where, data }) => {
    if (where.executionEpoch !== undefined && req.executionEpoch !== where.executionEpoch) return { count: 0 };
    Object.assign(req, data); return { count: 1 };
  });
  db.commandRequest.update.mockImplementation(({ data }) => Object.assign(req, data));
  db.commandTarget.findMany.mockImplementation(({ where }) => structuredClone(targets.filter(t => !where.id || where.id.in.includes(t.id))));
  db.commandTarget.findUnique.mockImplementation(({ where }) => ({ ...targets.find(t => t.id === where.id), commandRequest: structuredClone(req) }));
  db.commandTarget.updateMany.mockImplementation(({ where, data }) => {
    const matching = targets.filter(t => (!where.id || where.id === t.id) && (!where.status || (typeof where.status === "string" ? where.status === t.status : where.status.in.includes(t.status))));
    for (const t of matching) Object.assign(t, data);
    return { count: matching.length };
  });
  db.commandTarget.update.mockImplementation(({ where, data }) => Object.assign(targets.find(t => t.id === where.id)!, data));
  db.job.findMany.mockResolvedValue([]); db.serverAgentJob.findMany.mockResolvedValue([]);
  mocks.authorize.mockResolvedValue({ ok: true });
  const pending = new Map<string, (value: ReturnType<typeof result>) => void>();
  const dispatched: string[] = [];
  let peak = 0;
  mocks.agent.mockImplementation(({ commandTargetId: id }) => new Promise(resolve => {
    dispatched.push(id); pending.set(id, resolve); peak = Math.max(peak, pending.size);
  }));
  const finish = (i: number, exit = 0, unknown = false) => {
    const id = `t${i}`; const resolve = pending.get(id)!; pending.delete(id); resolve(result(exit, unknown));
  };
  return { req, targets, dispatched, finish, peak: () => peak, run: () => executeTargets(req.id, undefined, 0) };
}

it.each(["text", "target rows", "ordinal"])("uses the reviewed Agent timeout and refuses changed %s before filling another slot", async drift => {
  const f = fixture(3);
  const content = { ...f.req, command: "hostname", serverIds: f.targets.map(target => target.server.id) };
  const lockedTargets = content.serverIds.map((serverId, dispatchOrder) => ({ id: `t${dispatchOrder}`, serverId, dispatchOrder }));
  const review = { sha256: commandContentSha256(content, 46_000), executionTimeoutMs: 46_000 };
  Object.assign(f.req, { idempotencyKey: "ai-hosted-action:card", policyEvidence: { reviewedCommand: review } });
  mocks.db.$queryRaw.mockImplementation(async (query: TemplateStringsArray) => {
    const sql = query.join("?");
    if (sql.includes("FROM command_targets")) return lockedTargets;
    if (sql.includes("FROM settings")) return [{ value: "46000" }];
    return [{ ...content, review }];
  });
  const done = f.run();
  await vi.waitFor(() => expect(f.dispatched).toEqual(["t0", "t1"]));
  expect(mocks.agent).toHaveBeenCalledWith(expect.objectContaining({ command: "hostname", timeoutMs: 46_000 }));
  if (drift === "text") content.command = "date";
  if (drift === "target rows") lockedTargets[2]!.id = "replacement";
  if (drift === "ordinal") lockedTargets[2]!.dispatchOrder = 1;
  f.finish(0);
  await vi.waitFor(() => expect(mocks.db.$queryRaw.mock.calls.filter(([query]) => query.join("?").includes("FROM command_targets"))).toHaveLength(2));
  f.finish(1);
  await expect(done).rejects.toBeInstanceOf(CommandContentChangedError);
  expect(f.dispatched).toEqual(["t0", "t1"]);
  expect(f.targets.map(target => target.status)).toEqual(["COMPLETED", "COMPLETED", "APPROVED"]);
});

it("retains the Agent result and fails only unstarted work when recovery cannot verify its review", async () => {
  const f = fixture(2);
  Object.assign(f.targets[0]!, { status: "RUNNING", executionChannel: "AGENT", outcomeUnknown: true });
  mocks.db.serverAgentJob.findMany.mockResolvedValue([{
    id: "job-0", commandTargetId: "t0", status: "COMPLETED", exitCode: 0, stdout: "saved", stderr: "", completedAt: new Date(),
  }]);
  mocks.enqueue.mockRejectedValueOnce(new CommandContentChangedError());
  expect(await recoverStaleRunningCommandRequests()).toEqual({ recovered: 1 });
  expect(f.req).toMatchObject({ status: "FAILED", executionEpoch: 1, workerId: null });
  expect(f.targets[0]).toMatchObject({ status: "COMPLETED", stdout: "saved", outcomeUnknown: false });
  expect(f.targets[1]).toMatchObject({ status: "FAILED", exitCode: 255, startedAt: null });
  expect(mocks.db.executionLog.create.mock.calls.some(([{ data }]) => data.summary.includes("resuming"))).toBe(false);
});

it("settles a target whose executor threw as FAILED with the reason instead of leaving it RUNNING", async () => {
  const f = fixture(1);
  mocks.db.commandTarget.findUnique.mockRejectedValue(new Error("db exploded"));
  expect(await f.run()).toEqual({ totalCount: 1, completedCount: 0 });
  expect(f.targets[0]).toMatchObject({ status: "FAILED", exitCode: 255 });
  expect((f.targets[0] as { stderr?: string }).stderr).toContain("db exploded");
});

it("reserves only ordinal zero until its successful exit", async () => {
  const f = fixture(3, { canaryFirst: true }); const done = f.run();
  await vi.waitFor(() => expect(f.dispatched).toEqual(["t0"]));
  expect(f.targets.map(t => t.status)).toEqual(["RUNNING", "APPROVED", "APPROVED"]);
  f.finish(0); await vi.waitFor(() => expect(f.dispatched).toEqual(["t0", "t1", "t2"]));
  f.finish(1); f.finish(2); expect(await done).toEqual({ totalCount: 3, completedCount: 3 });
});

it("skips every queued target after canary failure", async () => {
  const f = fixture(3, { canaryFirst: true }); const done = f.run();
  await vi.waitFor(() => expect(f.dispatched).toEqual(["t0"])); f.finish(0, 1); await done;
  expect(f.req.haltReason).toBe("CANARY_FAILED"); expect(f.dispatched).toEqual(["t0"]);
  for (const target of f.targets.slice(1)) expect(target).toMatchObject({ status: "CANCELLED", skipReason: "CANARY_FAILED", startedAt: null });
});

it.each([1, 2, 3, 4, 5])("keeps at most %i active and refills the first free slot", async limit => {
  const f = fixture(limit + 1, { maxConcurrency: limit }); const done = f.run();
  await vi.waitFor(() => expect(f.dispatched).toHaveLength(limit)); f.finish(limit - 1);
  await vi.waitFor(() => expect(f.dispatched).toContain(`t${limit}`));
  for (let i = 0; i <= limit; i++) if (i !== limit - 1) f.finish(i);
  expect((await done).completedCount).toBe(limit + 1); expect(f.peak()).toBe(limit);
});

it.each([{ stop: true, unknown: false, reason: "TARGET_FAILED" }, { stop: false, unknown: true, reason: "OUTCOME_UNKNOWN" }])("$reason skips only unreserved work and drains its peer", async ({ stop, unknown, reason }) => {
  const f = fixture(3, { stopOnFailure: stop }); const done = f.run();
  await vi.waitFor(() => expect(f.dispatched).toHaveLength(2)); f.finish(1, 1, unknown);
  await vi.waitFor(() => expect(f.req.haltReason).toBe(reason));
  expect(f.targets[0]!.status).toBe("RUNNING"); expect(f.targets[2]).toMatchObject({ status: "CANCELLED", skipReason: reason, startedAt: null });
  f.finish(0); await done; expect(f.dispatched).toEqual(["t0", "t1"]); expect(f.targets[0]!.status).toBe("COMPLETED");
});

it("checks live authorization again at the next wave and halts despite stopOnFailure=false", async () => {
  const f = fixture(3, { maxConcurrency: 1 }); const done = f.run();
  await vi.waitFor(() => expect(f.dispatched).toEqual(["t0"]));
  mocks.authorize.mockResolvedValue({ ok: false, reason: "scope removed" }); f.finish(0); await done;
  expect(mocks.authorize.mock.calls.map(call => call[2])).toEqual(["s0", "s1"]);
  expect(f.req.haltReason).toBe("AUTHORIZATION_REVOKED"); expect(f.dispatched).toEqual(["t0"]);
  expect(f.targets[2]).toMatchObject({ status: "CANCELLED", skipReason: "AUTHORIZATION_REVOKED" });
});

it("honors pre-upgrade SSH evidence without a new dispatch marker and fences the stale epoch", async () => {
  const project = vi.fn().mockResolvedValue(true);
  registerCommandOutcomeHandler("ai", { project });
  const f = fixture(2); Object.assign(f.targets[0]!, { status: "RUNNING", executionChannel: "SSH", outcomeUnknown: true, sshDispatchedAt: null });
  expect(await recoverStaleRunningCommandRequests()).toEqual({ recovered: 1 });
  expect(project).toHaveBeenCalledExactlyOnceWith("req");
  expect(f.req).toMatchObject({ status: "FAILED", executionEpoch: 1, haltReason: "OUTCOME_UNKNOWN" });
  expect(f.targets[0]).toMatchObject({ status: "FAILED", outcomeUnknown: true, skipReason: null, sshDispatchedAt: null });
  expect(f.targets[1]).toMatchObject({ status: "CANCELLED", skipReason: "OUTCOME_UNKNOWN", startedAt: null, executionChannel: null, exitCode: null, outcomeUnknown: false });
  await expect(f.run()).rejects.toBeInstanceOf(LeaseLostError);
  expect(mocks.enqueue).not.toHaveBeenCalled(); expect(f.dispatched).toEqual([]);
});

it.each([
  { canaryFirst: true, stopOnFailure: false },
  { canaryFirst: false, stopOnFailure: true },
])("preserves a confirmed cancellation during rollout recovery with %o", async rollout => {
  const f = fixture(2, rollout);
  f.req.status = "CANCELLING";
  Object.assign(f.targets[0]!, { status: "CANCELLING", executionChannel: "AGENT", outcomeUnknown: true });
  Object.assign(f.targets[1]!, { status: "CANCELLED", exitCode: 130 });
  mocks.db.serverAgentJob.findMany.mockResolvedValue([{
    id: "job-0", commandTargetId: "t0", status: "CANCELLED", exitCode: 130, claimedAt: new Date(0), completedAt: new Date(),
  }]);
  expect(await recoverStaleRunningCommandRequests()).toEqual({ recovered: 1 });
  expect(f.targets[0]).toMatchObject({ status: "CANCELLED", outcomeUnknown: false });
  expect(f.req).toMatchObject({ status: "CANCELLED", haltReason: null });
  expect(mocks.enqueue).not.toHaveBeenCalled();
});

it("reconciles completed Agent receipts even when the claimed target had outcomeUnknown=true", async () => {
  const f = fixture(2);
  Object.assign(f.targets[0]!, { status: "RUNNING", executionChannel: "AGENT", outcomeUnknown: true, sshDispatchedAt: null });
  mocks.db.serverAgentJob.findMany.mockResolvedValue([
    {
      id: "job-1",
      commandTargetId: "t0",
      status: "COMPLETED",
      exitCode: 0,
      stdout: "ok",
      stderr: "",
      completedAt: new Date("2026-11-28T01:00:00Z"),
    },
  ]);
  expect(await recoverStaleRunningCommandRequests()).toEqual({ recovered: 1 });
  expect(f.targets[0]).toMatchObject({ status: "COMPLETED", exitCode: 0, outcomeUnknown: false });
  expect(f.req.haltReason).toBeNull();
  expect(mocks.enqueue).toHaveBeenCalledWith(
    expect.objectContaining({ commandRequestId: "req", executionEpoch: 1 }),
    expect.anything(),
  );
});

it("recovers the last active Agent without retrieving output from already settled peers", async () => {
  const f = fixture(3);
  Object.assign(f.targets[0]!, { status: "COMPLETED", exitCode: 0 });
  Object.assign(f.targets[2]!, { status: "RUNNING", executionChannel: "AGENT", outcomeUnknown: true });
  mocks.db.serverAgentJob.findMany.mockImplementation(({ where, select }) => {
    if (!select.stdout && !select.stderr) return [{ id: "job-0" }];
    if (where.commandTargetId.in.includes("t0")) throw new Error("read output of a settled target");
    return [{ id: "job-2", commandTargetId: "t2", status: "COMPLETED", exitCode: 0, stdout: "last result", stderr: "", completedAt: new Date() }];
  });
  expect(await recoverStaleRunningCommandRequests()).toEqual({ recovered: 1 });
  expect(f.targets[2]).toMatchObject({ status: "COMPLETED", outcomeUnknown: false, stdout: "last result" });
  expect(mocks.enqueue).toHaveBeenCalledTimes(1);
});

it("latches AUTHORIZATION_REVOKED when Agent claim is denied for revoked authorization", async () => {
  const f = fixture(2, { maxConcurrency: 1 });
  mocks.agent.mockReset().mockResolvedValueOnce({
    stdout: "",
    stderr: "Command dispatch denied: permission revoked",
    exitCode: 255,
    authzRevoked: true,
  });
  await f.run();
  expect(f.targets[0]).toMatchObject({ status: "FAILED", exitCode: 255 });
  expect(f.req.haltReason).toBe("AUTHORIZATION_REVOKED");
  expect(f.targets[1]).toMatchObject({ status: "CANCELLED", skipReason: "AUTHORIZATION_REVOKED" });
});
