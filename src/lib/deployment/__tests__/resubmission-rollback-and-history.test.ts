import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetOperationHarness, type AnyFn } from "@/test/operation-harness";

const h = await vi.hoisted(async () => (await import("@/test/operation-harness")).createOperationHarness());

vi.mock("@/lib/db", () => h.modules.db());
vi.mock("@/lib/command/service", () => h.modules.commandService());
vi.mock("@/lib/command/service-execution", () => h.modules.commandExecution());
vi.mock("@/lib/notification/service", () => h.modules.notification());
vi.mock("@/lib/notification/operation-task-events", () => h.modules.operationTaskEvents());
vi.mock("@/lib/auth/audit-log", () => h.modules.auditLog());
vi.mock("@/lib/auth/command-execution-authz", () => h.modules.commandExecutionAuthz());
vi.mock("@/lib/auth/owner-session", () => h.modules.ownerSession());
vi.mock("@/lib/concurrency/advisory-lock", () => h.modules.advisoryLock());
vi.mock("@/lib/command/approval-policy-settings", () => h.modules.approvalPolicySettings());
vi.mock("@/lib/command/target-availability", (importOriginal) => h.modules.targetAvailability(importOriginal));
vi.mock("@/lib/job/service", () => h.modules.jobService());
vi.mock("node:fs", (importOriginal) => h.modules.nodeFs(importOriginal));
vi.mock("@/lib/settings/runtime", () => h.modules.runtimeSettings());
vi.mock("@/lib/storage/access-control", () => h.modules.storageAccess());
vi.mock("@/lib/sync/service-crud", () => h.modules.syncCrud());
import { ConflictError, ValidationError } from "@/lib/errors";
import { targetMayHaveRun } from "@/lib/command/dispatch-evidence";
import { createDeploymentRollbackRun, createDeploymentRunFromTemplate, listDeploymentRuns } from "@/lib/deployment/service";
import { pruneOperationTaskHistory } from "@/lib/operation-task/retention";

beforeEach(() => resetOperationHarness(h));

/* ── 2. Deployment retries never re-submit ───────────────────────────────── */

const teamSession = { userId: "u1", roles: ["operator" as const], currentTeamId: "team_a" };
const template = { id: "tmpl1", name: "Web", command: "deploy {{v}}", rollbackCommand: "undo {{v}}", variables: ["v"], createdById: "u1", isBuiltin: false };

function primeDeploymentLaunch() {
  h.prisma.server.findMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) =>
    where.id.in.map((id) => ({ id, enabled: true, teamId: "team_a", operatingSystem: "LINUX" })));
  h.prisma.commandTemplate.findFirst.mockResolvedValue(template);
}

describe("P1: a deployment that already submitted its command is never submitted again", () => {
  const input = { templateId: "tmpl1", serverIds: ["srv1"], variables: { v: "1" }, requesterId: "u1", idempotencyKey: "browser-key" };
  const existing = (overrides: Record<string, unknown>) => ({
    id: "dep1", teamId: "team_a", createdBy: "u1", templateId: "tmpl1", serverIds: ["srv1"], variables: { v: "1" },
    renderedCommand: "deploy 1", idempotencyKey: "v2:hash", commandRequestId: null, status: "PENDING", ...overrides,
  });

  it.each(["COMPLETED", "FAILED", "CANCELLED", "REJECTED", "RUNNING"])(
    "returns a %s run whose command retention pruned (link cleared) without submitting anything", async (status) => {
      primeDeploymentLaunch();
      const run = existing({ status, completedAt: new Date() });
      h.prisma.deploymentRun.findFirst.mockResolvedValueOnce(run);
      await expect(createDeploymentRunFromTemplate(input, teamSession)).resolves.toBe(run);
      expect(h.createCommandRequest).not.toHaveBeenCalled();
      expect(h.prisma.deploymentRun.updateMany).not.toHaveBeenCalled();
    });

  it("returns a rejected command on replay even before the history page reconciles it", async () => {
    primeDeploymentLaunch();
    h.prisma.deploymentRun.findFirst.mockResolvedValueOnce(existing({ commandRequestId: "cmd", commandRequest: { status: "REJECTED" } }));
    const receipt = await createDeploymentRunFromTemplate(input, teamSession);
    expect(receipt.status).toBe("REJECTED");
    expect(receipt).not.toHaveProperty("commandRequest");
    expect(h.createCommandRequest).not.toHaveBeenCalled();
  });

  it("an unlinked PENDING run submits once, linked inside the command's own transaction", async () => {
    primeDeploymentLaunch();
    h.prisma.deploymentRun.findFirst.mockResolvedValueOnce(existing({})).mockResolvedValueOnce(existing({ commandRequestId: "cmd-r" }));
    h.prisma.commandRequest.findUniqueOrThrow.mockResolvedValue({ status: "PENDING_APPROVAL" });
    h.prisma.deploymentRun.updateMany.mockResolvedValue({ count: 1 });
    h.createCommandRequest.mockImplementation(async (payload: Record<string, unknown>, _s: unknown, _src: unknown, record: AnyFn) => {
      await record(h.prisma, "cmd-r");
      return { ...payload, id: "cmd-r", status: "PENDING_APPROVAL", initiatedByType: "ASSISTANT", teamId: "team_a" };
    });
    const run = await createDeploymentRunFromTemplate(input, teamSession);
    expect(run).toMatchObject({ id: "dep1", commandRequestId: "cmd-r" });
    expect(h.createCommandRequest).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: "deployment:dep1" }), undefined, undefined, expect.any(Function), expect.anything());
    // The only link write is the transactional one, and it requires the run to still be unsubmitted.
    expect(h.prisma.deploymentRun.updateMany).toHaveBeenCalledTimes(1);
    expect(h.prisma.deploymentRun.updateMany).toHaveBeenCalledWith({
      where: { id: "dep1", teamId: "team_a", commandRequestId: null, status: "PENDING" },
      data: { commandRequestId: "cmd-r", status: "PENDING" },
    });
  });

  it("a fresh launch links its run in the command's transaction (no separate link write)", async () => {
    primeDeploymentLaunch();
    h.prisma.deploymentRun.findFirst.mockResolvedValue(null);
    h.prisma.deploymentRun.create.mockImplementation(async ({ data }: { data: object }) => ({ id: "dep-new", ...data }));
    h.prisma.deploymentSnapshot.create.mockImplementation(async ({ data }: { data: object }) => ({ id: "snap-new", ...data }));
    h.prisma.deploymentRun.update.mockImplementation(async ({ where, data }: { where: { id: string }; data: object }) => ({ id: where.id, ...data }));
    h.prisma.commandRequest.findUniqueOrThrow.mockResolvedValue({ status: "APPROVED" });
    h.prisma.deploymentRun.updateMany.mockResolvedValue({ count: 1 });
    h.prisma.deploymentRun.findUniqueOrThrow.mockResolvedValue({ id: "dep-new", commandRequestId: "cmd-f", status: "RUNNING" });
    h.createCommandRequest.mockImplementation(async (payload: Record<string, unknown>, _s: unknown, _src: unknown, record: AnyFn) => {
      await record(h.prisma, "cmd-f");
      return { ...payload, id: "cmd-f", status: "APPROVED", initiatedByType: "ASSISTANT", teamId: "team_a" };
    });
    const run = await createDeploymentRunFromTemplate({ ...input, idempotencyKey: undefined }, teamSession);
    expect(run).toMatchObject({ id: "dep-new", commandRequestId: "cmd-f", status: "RUNNING" });
    expect(h.prisma.deploymentRun.updateMany).toHaveBeenCalledWith({
      where: { id: "dep-new", teamId: "team_a", commandRequestId: null, status: "PENDING" },
      data: { commandRequestId: "cmd-f", status: "RUNNING" },
    });
    // The snapshot link is the only plain update; no post-hoc command link.
    expect(h.prisma.deploymentRun.update.mock.calls.every(([args]: [any]) => !("commandRequestId" in args.data))).toBe(true);
  });

  it("rolls the command back when the run was settled meanwhile", async () => {
    primeDeploymentLaunch();
    h.prisma.deploymentRun.findFirst.mockResolvedValueOnce(existing({}));
    h.prisma.commandRequest.findUniqueOrThrow.mockResolvedValue({ status: "APPROVED" });
    h.prisma.deploymentRun.updateMany.mockResolvedValue({ count: 0 });
    h.createCommandRequest.mockImplementation(async (_p: unknown, _s: unknown, _src: unknown, record: AnyFn) => {
      await record(h.prisma, "cmd-x");
      return { id: "cmd-x" };
    });
    await expect(createDeploymentRunFromTemplate(input, teamSession)).rejects.toBeInstanceOf(ConflictError);
  });

  it("retention keeps a FAILED deployment's command and every command an unlinked rollback can still claim by key", async () => {
    h.prisma.commandRequest.groupBy.mockResolvedValue([{ teamId: "team_a" }]);
    h.prisma.downloadTask.groupBy.mockResolvedValue([]);
    h.prisma.deploymentRun.groupBy.mockResolvedValue([]);
    h.prisma.commandRequest.findMany.mockResolvedValue([{ id: "keep-latest" }]);
    h.prisma.commandRequest.deleteMany.mockResolvedValue({ count: 3 });
    h.prisma.downloadTask.findMany.mockResolvedValue([]);
    h.prisma.downloadTask.deleteMany.mockResolvedValue({ count: 0 });
    h.prisma.deploymentRun.deleteMany.mockResolvedValue({ count: 0 });
    h.prisma.deploymentRun.findMany.mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
      where.commandRequestId === null ? [{ id: "dep-unlinked", idempotencyKey: "legacy-ext-key" }] : []);
    h.prisma.deploymentRollbackRun.findMany.mockResolvedValue([{ id: "rb-unlinked" }]);

    await pruneOperationTaskHistory({ now: new Date("2026-12-01T00:00:00Z") });

    // A deployment run is linked in its command's transaction: an unlinked one claims no command by key.
    expect(h.prisma.deploymentRun.findMany).not.toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ commandRequestId: null }),
    }));
    const where = h.prisma.commandRequest.deleteMany.mock.calls[0]![0].where;
    expect(where.deploymentRuns).toEqual({ none: { status: { in: ["PENDING", "RUNNING", "FAILED"] } } });
    expect(where.OR).toEqual([{ idempotencyKey: null }, { idempotencyKey: { notIn: ["deployment-rollback:rb-unlinked"] } }]);
  });
});

/* ── 3. Rollback targets from dispatch evidence ──────────────────────────── */

describe("P1: a rollback runs only where the deployment can have run", () => {
  const dispatched = { serverId: "srv-ran", status: "FAILED", exitCode: 1, outcomeUnknown: false, executionChannel: "SSH", sshDispatchedAt: new Date() };
  const refusedBeforeDispatch = { serverId: "srv-refused", status: "FAILED", exitCode: 255, outcomeUnknown: false, executionChannel: null, sshDispatchedAt: null };
  const haltedInQueue = { serverId: "srv-halted", status: "CANCELLED", exitCode: null, outcomeUnknown: false, executionChannel: null, sshDispatchedAt: null };
  const agentRan = { serverId: "srv-agent", status: "COMPLETED", exitCode: 0, outcomeUnknown: false, executionChannel: "AGENT", sshDispatchedAt: null };
  const unknown = { serverId: "srv-unknown", status: "FAILED", exitCode: 255, outcomeUnknown: true, executionChannel: null, sshDispatchedAt: null };

  it("classifies dispatch evidence", () => {
    expect(targetMayHaveRun(dispatched)).toBe(true);
    expect(targetMayHaveRun(agentRan)).toBe(true);
    expect(targetMayHaveRun(unknown)).toBe(true);
    expect(targetMayHaveRun({ ...refusedBeforeDispatch, exitCode: 2 })).toBe(true); // a remote process's result (legacy row)
    expect(targetMayHaveRun(refusedBeforeDispatch)).toBe(false);
    expect(targetMayHaveRun(haltedInQueue)).toBe(false);
    expect(targetMayHaveRun({ ...haltedInQueue, status: "REJECTED" })).toBe(false);
    expect(targetMayHaveRun({ ...haltedInQueue, status: "CANCELLED", exitCode: 130 })).toBe(false);
  });

  function primeRollback(targets: unknown[]) {
    h.prisma.deploymentRun.findFirst.mockResolvedValue({
      id: "dep1", teamId: "team_a", status: "FAILED", commandRequestId: "cmd-src", commandRequest: { status: "FAILED" },
      snapshot: { id: "snap1", templateName: "Web", rollbackCommand: "undo", createdBy: "author", serverIds: ["srv-ran", "srv-refused", "srv-halted", "srv-agent"] },
    });
    h.prisma.commandTarget.findMany.mockResolvedValue(targets);
    h.prisma.server.findMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.map((id) => ({ id })));
    h.prisma.deploymentRollbackRun.findMany.mockResolvedValue([]);
    h.prisma.deploymentRollbackRun.create.mockImplementation(async ({ data }: { data: object }) => ({ id: "rb1", ...data }));
    h.prisma.deploymentRollbackRun.update.mockImplementation(async ({ data }: { data: object }) => ({ id: "rb1", ...data }));
    h.createCommandRequest.mockImplementation(async (payload: Record<string, unknown>) => ({ ...payload, id: "cmd-rb", status: "PENDING_APPROVAL", initiatedByType: "ASSISTANT", teamId: "team_a" }));
  }

  it("leaves out targets refused before dispatch and targets a halted rollout never started", async () => {
    primeRollback([dispatched, refusedBeforeDispatch, haltedInQueue, agentRan]);
    await createDeploymentRollbackRun({ sourceRunId: "dep1", requesterId: "u1" }, teamSession);
    expect(h.prisma.commandTarget.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { commandRequestId: "cmd-src" } }));
    expect(h.prisma.deploymentRollbackRun.create).toHaveBeenCalledWith({ data: expect.objectContaining({ serverIds: ["srv-ran", "srv-agent"] }) });
    expect(h.createCommandRequest).toHaveBeenCalledWith(expect.objectContaining({ serverIds: ["srv-ran", "srv-agent"] }), undefined, undefined, undefined, expect.anything());
  });

  it("refuses a rollback when the deployment reached no server at all", async () => {
    primeRollback([refusedBeforeDispatch, haltedInQueue]);
    await expect(createDeploymentRollbackRun({ sourceRunId: "dep1", requesterId: "u1" }, teamSession)).rejects.toBeInstanceOf(ValidationError);
    expect(h.prisma.deploymentRollbackRun.create).not.toHaveBeenCalled();
    expect(h.createCommandRequest).not.toHaveBeenCalled();
  });
});

/* ── 8. Deployment history only lists servers the viewer may read ───────── */

describe("P2: deployment history target lists are scoped to the viewer", () => {
  const run = {
    id: "dep1", teamId: "team_a", status: "COMPLETED", completedAt: new Date(), errorMessage: null, createdAt: new Date(), commandRequestId: null, commandRequest: null,
    serverIds: ["srv-ok", "srv-hidden", "srv-moved"], createdBy: "u1",
    snapshot: { id: "snap1", serverIds: ["srv-ok", "srv-hidden", "srv-moved"], createdBy: "u1" },
    rollbackAttempts: [{ id: "rb1", status: "COMPLETED", completedAt: new Date(), errorMessage: null, commandRequest: null, serverIds: ["srv-moved", "srv-ok"] }],
  };

  it("keeps only readable servers that still belong to the run's customer", async () => {
    h.prisma.deploymentRun.findMany.mockResolvedValue([run]);
    // srv-hidden is not readable (per-server grant); srv-moved now belongs to another customer.
    h.prisma.server.findMany.mockResolvedValue([{ id: "srv-ok", teamId: "team_a" }, { id: "srv-moved", teamId: "team_b" }]);
    const [listed] = await listDeploymentRuns({ ...teamSession, permissions: ["deploy:read", "server:read"] as never[] });
    expect(h.prisma.server.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: { in: ["srv-ok", "srv-hidden", "srv-moved"] } }),
      select: { id: true, teamId: true },
    }));
    expect(listed!.serverIds).toEqual(["srv-ok"]);
    expect(listed!.snapshot!.serverIds).toEqual(["srv-ok"]);
    expect(listed!.rollbackAttempts[0]!.serverIds).toEqual(["srv-ok"]);
  });

  it("lists no server ids at all without server:read", async () => {
    h.prisma.deploymentRun.findMany.mockResolvedValue([run]);
    const [listed] = await listDeploymentRuns({ ...teamSession, permissions: ["deploy:read"] as never[] });
    expect(h.prisma.server.findMany).not.toHaveBeenCalled();
    expect(listed!.serverIds).toEqual([]);
    expect(listed!.snapshot!.serverIds).toEqual([]);
    expect(listed!.rollbackAttempts[0]!.serverIds).toEqual([]);
  });
});
