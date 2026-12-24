import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Agent timeouts and lease expiry against a stateful job store that applies the
 * same conditional updates the database would. A job the Agent has claimed
 * must never be reported as finished (or fall back to SSH) unless the Agent
 * itself reported; only a job that provably stayed PENDING may fall back.
 */
type Job = { commandTargetId?: string; timeoutMs?: number; id: string; serverId: string; status: string; completedAt: Date | null; exitCode: number | null; stdout: string | null; stderr: string | null; leaseExpiresAt: Date | null; claimedAt: Date | null; claimTokenHash?: string | null; createdAt: Date; command: string };

const { jobs, hooks, commandTarget, authorize } = vi.hoisted(() => ({
  jobs: new Map<string, Job>(),
  commandTarget: { findUnique: vi.fn(), updateMany: vi.fn() },
  authorize: vi.fn(),
  hooks: { beforeUpdate: null as null | ((where: Record<string, unknown>) => void) },
}));

function matches(job: Job, where: Record<string, unknown>): boolean {
  for (const [key, expected] of Object.entries(where)) {
    if (key === "OR") { if (!(expected as Record<string, unknown>[]).some((clause) => matches(job, clause))) return false; continue; }
    if (key === "AND") { if (!matches(job, expected as Record<string, unknown>)) return false; continue; }
    const actual = (job as unknown as Record<string, unknown>)[key] ?? null;
    if (expected && typeof expected === "object" && !(expected instanceof Date)) {
      const condition = expected as { in?: unknown[]; lt?: Date; not?: unknown };
      if (condition.in && !condition.in.includes(actual)) return false;
      if ("not" in condition && actual === condition.not) return false;
      if (condition.lt && !(actual instanceof Date && actual.getTime() < condition.lt.getTime())) return false;
      continue;
    }
    if (actual !== expected) return false;
  }
  return true;
}

vi.mock("@/lib/db", () => {
  const serverAgentJob = {
    create: vi.fn(async ({ data }: { data: Partial<Job> }) => {
      const job: Job = { id: `job${jobs.size + 1}`, status: "PENDING", completedAt: null, exitCode: null, stdout: null, stderr: null, leaseExpiresAt: null, claimedAt: null, createdAt: new Date(), command: "", serverId: "srv1", ...data } as Job;
      jobs.set(job.id, job);
      return { ...job };
    }),
    findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (jobs.get(where.id) ? { ...jobs.get(where.id)! } : null)),
    findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
      const found = [...jobs.values()].find((job) => matches(job, where));
      return found ? { ...found } : null;
    }),
    updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Partial<Job> }) => {
      hooks.beforeUpdate?.(where);
      let count = 0;
      for (const job of jobs.values()) if (matches(job, where)) { Object.assign(job, data); count += 1; }
      return { count };
    }),
  };
  const prisma = {
    server: { findUnique: vi.fn(async () => ({ operatingSystem: "LINUX", managementMode: "AGENT", agentLastSeenAt: new Date() })) },
    serverAgentJob,
    $transaction: vi.fn(async (callback: (tx: unknown) => unknown) => callback({
      serverAgentJob, commandTarget, agentInstallSlot: { findFirst: async () => null }, $queryRaw: async () => [{ id: "srv1" }],
    })),
  };
  return { prisma };
});
vi.mock("@/lib/auth/command-execution-authz", () => ({ assertRequesterMayExecuteCommand: authorize }));
vi.mock("@/lib/ssh/client", () => ({ buildSshParamsFromServer: vi.fn(), execRemoteCommand: vi.fn() }));
vi.mock("../monitor", () => ({ MONITOR_SCRIPT: "echo metrics" }));

import { CommandCancellationUnconfirmedError } from "@/lib/command/cancellation-error";
import { claimNextServerAgentJob, completeServerAgentJob, heartbeatServerAgentJob } from "../agent-service";
import { executeCommandWithAgent } from "@/lib/command/agent-dispatch";

beforeEach(() => {
  vi.useFakeTimers();
  jobs.clear();
  hooks.beforeUpdate = null;
});
afterEach(() => vi.useRealTimers());

async function settle<T>(promise: Promise<T>, ms: number) {
  const outcome = promise.then((value) => ({ value }), (error: unknown) => ({ error }));
  await vi.advanceTimersByTimeAsync(ms);
  return outcome;
}

describe("Agent command timeout", () => {
  it("falls back (null) only when the job provably never left PENDING", async () => {
    const outcome = await settle(executeCommandWithAgent({ serverId: "srv1", command: "uptime", timeoutMs: 1 }), 12_000);
    expect(outcome).toEqual({ value: null });
    expect(jobs.get("job1")).toMatchObject({ status: "CANCELLED", exitCode: 124 });
  });

  it("does not fall back to SSH when the Agent claims the job at the moment the deadline passes", async () => {
    // The last poll still saw PENDING; the Agent claims right before the
    // timeout's update. The old code cancelled PENDING-or-CLAIMED, then
    // returned null from its stale PENDING read → SSH ran the command again.
    hooks.beforeUpdate = (where) => {
      if (where.status === "PENDING" && jobs.get("job1")?.status === "PENDING") {
        Object.assign(jobs.get("job1")!, { status: "CLAIMED", claimedAt: new Date() });
      }
    };
    const outcome = await settle(executeCommandWithAgent({ serverId: "srv1", command: "systemctl restart app", timeoutMs: 1 }), 60_000);
    expect(outcome).not.toEqual({ value: null });
    expect(outcome).toEqual({ error: expect.any(CommandCancellationUnconfirmedError) });
    // A cancellation request for the live Agent, not a fabricated completion.
    expect(jobs.get("job1")).toMatchObject({ status: "CANCELLED", completedAt: null });
    expect(await heartbeatServerAgentJob({ serverId: "srv1", agentTokenHash: "digest", jobId: "job1" })).toEqual({ ok: true, cancelled: true });
  });

  it("returns the Agent's own report when it acknowledges the stop in time", async () => {
    const promise = executeCommandWithAgent({ serverId: "srv1", command: "sleep 600", timeoutMs: 1 });
    await vi.advanceTimersByTimeAsync(0); // job created, Agent claims it
    Object.assign(jobs.get("job1")!, { status: "CLAIMED", claimedAt: new Date() });
    const outcome = promise.then((value) => ({ value }), (error: unknown) => ({ error }));
    await vi.advanceTimersByTimeAsync(12_000); // past the deadline: cancel requested
    expect(jobs.get("job1")).toMatchObject({ status: "CANCELLED", completedAt: null });
    await completeServerAgentJob({ serverId: "srv1", agentTokenHash: "digest", jobId: "job1", exitCode: 130, stderr: "terminated" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await outcome).toEqual({ value: expect.objectContaining({ exitCode: 130, cancelled: true }) });
  });
});

describe("A job whose text carries a secret", () => {
  const secret = { serverId: "srv1", command: "install --key hunter2", redactCommandWhenDone: true };

  it("keeps no text once the Agent reports it, and a job without the mark keeps its text", async () => {
    const marked = executeCommandWithAgent({ ...secret, timeoutMs: 60_000 });
    await vi.advanceTimersByTimeAsync(0);
    await claimNextServerAgentJob("srv1", "digest");
    await completeServerAgentJob({ serverId: "srv1", agentTokenHash: "digest", jobId: "job1", exitCode: 0, stdout: "ok" });
    expect(await settle(marked, 1_000)).toEqual({ value: expect.objectContaining({ exitCode: 0, stdout: "ok" }) });
    expect(jobs.get("job1")?.command).toBe("[redacted]");

    const plain = executeCommandWithAgent({ serverId: "srv1", command: "uptime", timeoutMs: 60_000 });
    await vi.advanceTimersByTimeAsync(0);
    await claimNextServerAgentJob("srv1", "digest");
    await completeServerAgentJob({ serverId: "srv1", agentTokenHash: "digest", jobId: "job2", exitCode: 0 });
    await settle(plain, 1_000);
    expect(jobs.get("job2")?.command).toBe("uptime");
  });

  it("keeps no text when no Agent took it in time, or when the Agent never acknowledged the stop", async () => {
    expect(await settle(executeCommandWithAgent({ ...secret, timeoutMs: 1 }), 12_000)).toEqual({ value: null });
    expect(jobs.get("job1")).toMatchObject({ status: "CANCELLED", exitCode: 124, command: "[redacted]" });

    const unknown = executeCommandWithAgent({ ...secret, timeoutMs: 1 });
    await vi.advanceTimersByTimeAsync(0);
    Object.assign(jobs.get("job2")!, { status: "CLAIMED", claimedAt: new Date() });
    expect(await settle(unknown, 60_000)).toEqual({ error: expect.any(CommandCancellationUnconfirmedError) });
    expect(jobs.get("job2")).toMatchObject({ status: "CANCELLED", completedAt: null, command: "[redacted]" });
  });

  it("keeps no text when its caller gives up before dispatch", async () => {
    const controller = new AbortController();
    const cancelled = executeCommandWithAgent({ ...secret, timeoutMs: 60_000, signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    expect(await settle(cancelled, 1_000)).toEqual({ value: expect.objectContaining({ exitCode: 130, cancelled: true }) });
    expect(jobs.get("job1")).toMatchObject({ status: "CANCELLED", command: "[redacted]" });
  });

  it("keeps the text of a job still pending, which an Agent may yet run", async () => {
    const { prisma } = await import("@/lib/db");
    const failing = executeCommandWithAgent({ ...secret, timeoutMs: 60_000 });
    vi.mocked(prisma.serverAgentJob.findUnique).mockRejectedValueOnce(new Error("connection reset"));
    expect(await settle(failing, 1_000)).toEqual({ error: expect.objectContaining({ message: "connection reset" }) });
    expect(jobs.get("job1")).toMatchObject({ status: "PENDING", command: secret.command });
    expect(await claimNextServerAgentJob("srv1", "digest")).toMatchObject({ status: "claimed", job: { command: secret.command } });
  });
});

describe("Agent job lease expiry", () => {
  it("keeps the claiming credential on the cancellation request, so only that credential's report settles it", async () => {
    jobs.set("job7", { id: "job7", serverId: "srv1", status: "PENDING", createdAt: new Date(), timeoutMs: 60_000, claimedAt: null, completedAt: null,
      exitCode: null, stdout: null, stderr: null, leaseExpiresAt: null, command: "long-task" });
    expect(await claimNextServerAgentJob("srv1", "digest")).toMatchObject({ status: "claimed", job: { id: "job7" } });
    expect(jobs.get("job7")).toMatchObject({ status: "CLAIMED", claimTokenHash: "digest" });
    vi.setSystemTime(Date.now() + 31_000);
    await claimNextServerAgentJob("srv1", "digest");
    expect(jobs.get("job7")).toMatchObject({ status: "CANCELLED", completedAt: null, claimTokenHash: "digest" });
  });

  it("records a cancellation request, not a completed job, and keeps the Agent's late result", async () => {
    jobs.set("job9", { id: "job9", serverId: "srv1", status: "CLAIMED", claimedAt: new Date(Date.now() - 120_000), leaseExpiresAt: new Date(Date.now() - 1_000), completedAt: null, exitCode: null, stdout: null, stderr: null, createdAt: new Date(), command: "long-task" });
    await claimNextServerAgentJob("srv1", "digest");
    expect(jobs.get("job9")).toMatchObject({ status: "CANCELLED", completedAt: null });
    // The Agent was only slow: it is told to stop and its real result lands.
    expect(await heartbeatServerAgentJob({ serverId: "srv1", agentTokenHash: "digest", jobId: "job9" })).toEqual({ ok: true, cancelled: true });
    await completeServerAgentJob({ serverId: "srv1", agentTokenHash: "digest", jobId: "job9", exitCode: 0, stdout: "done" });
    expect(jobs.get("job9")).toMatchObject({ status: "COMPLETED", stdout: "done", completedAt: expect.any(Date) });
  });
});

describe("PENDING jobs nobody claimed", () => {
  it.each([true, false])("checks the requester inside the claim transaction before delivering command text (grant=%s)", async (allowed) => {
    const now = new Date();
    jobs.set("cmd", { id: "cmd", serverId: "srv1", commandTargetId: "target", command: "uptime", status: "PENDING",
      createdAt: now, timeoutMs: 60_000, claimedAt: null, completedAt: null, exitCode: null, stdout: null, stderr: null, leaseExpiresAt: null });
    commandTarget.findUnique.mockResolvedValue({ commandRequest: { requesterId: "creator", teamId: "team", approvals: [] } });
    authorize.mockResolvedValue(allowed ? { ok: true } : { ok: false, reason: "membership revoked" });
    commandTarget.updateMany.mockResolvedValue({ count: 1 });
    const claimed = await claimNextServerAgentJob("srv1", "digest");
    expect(authorize).toHaveBeenCalledWith("creator", "team", "srv1", { requireExecutePermission: true, db: expect.objectContaining({ commandTarget }) });
    if (allowed) {
      expect(claimed).toMatchObject({ status: "claimed", job: { id: "cmd" } });
      expect(commandTarget.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({ data: { executionChannel: "AGENT", outcomeUnknown: true } }));
    } else {
      expect(claimed).toEqual({ status: "idle" });
      expect(jobs.get("cmd")).toMatchObject({ status: "FAILED", completedAt: now, stderr: expect.stringContaining("revoked") });
      // CommandTarget stays non-terminal here so executeTarget observes authzRevoked, fails the target cleanly,
      // and latches AUTHORIZATION_REVOKED to skip remaining queued rollout targets.
      expect(commandTarget.updateMany).not.toHaveBeenCalled();
    }
  });
  it("retires a job that outlived its own timeout and claims the next one", async () => {
    // The caller waits for the job's timeout and then cancels it; a job still PENDING long after that outlived a
    // caller that could not (the hub restarted). An Agent back from an outage must not run it with nobody waiting.
    jobs.clear();
    const base = { serverId: "srv1", status: "PENDING", completedAt: null, exitCode: null, stdout: null, stderr: null, leaseExpiresAt: null, claimedAt: null };
    jobs.set("stale", { ...base, id: "stale", command: "old", createdAt: new Date(Date.now() - 10 * 60_000), timeoutMs: 60_000 } as Job);
    jobs.set("fresh", { ...base, id: "fresh", command: "new", createdAt: new Date(), timeoutMs: 60_000 } as Job);

    const claimed = await claimNextServerAgentJob("srv1", "digest");
    expect(claimed).toMatchObject({ status: "claimed", job: { id: "fresh" } });
    expect(jobs.get("stale")).toMatchObject({ status: "CANCELLED", exitCode: 124 });
    expect(jobs.get("stale")?.completedAt).toBeInstanceOf(Date);
    expect(jobs.get("fresh")?.status).toBe("CLAIMED");
  });
});
