/** @vitest-environment node */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardedLinuxAgentRemoval, linuxAgentSelfRemoval } from "../agent-lifecycle-scripts";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  serverFindUnique: vi.fn(),
  serverUpdate: vi.fn(),
  liveAgentRows: vi.fn(),
  findTarget: vi.fn(),
  agentJobCreate: vi.fn(),
  agentJobUpdateMany: vi.fn(),
  agentJobFindUnique: vi.fn(),
  txJob: { updateMany: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn() },
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    $transaction: (fn: (tx: unknown) => unknown) => fn({
      $queryRaw: mocks.liveAgentRows,
      setting: { findUnique: async () => null },
      agentInstallSlot: { findFirst: async () => null },
      commandTarget: { findFirst: mocks.findTarget },
      serverAgentJob: { create: mocks.agentJobCreate, ...mocks.txJob },
    }),
    server: { findUnique: mocks.serverFindUnique, update: mocks.serverUpdate },
    serverAgentJob: {
      create: mocks.agentJobCreate,
      updateMany: mocks.agentJobUpdateMany,
      findUnique: mocks.agentJobFindUnique,
    },
  },
}));
vi.mock("@/lib/ssh/client", () => ({ buildSshParamsFromServer: vi.fn(), execRemoteCommand: vi.fn() }));
vi.mock("../monitor", () => ({ MONITOR_SCRIPT: "echo metrics" }));

import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { DB_UTC_NOW } from "@/lib/db/utc-now";
import { authenticateServerAgent, claimNextServerAgentJob, completeServerAgentJob, heartbeatServerAgentJob, issueServerAgentToken } from "../agent-service";
import { executeCommandWithAgent } from "@/lib/command/agent-dispatch";

describe("server Agent authentication and routing", () => {
  beforeEach(() => vi.resetAllMocks());
  it("does not enqueue work when cancellation precedes dispatch", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(executeCommandWithAgent({ serverId: "srv1", command: "fixture", timeoutMs: 1000, signal: controller.signal })).resolves.toMatchObject({ cancelled: true, exitCode: 130 });
    expect(mocks.agentJobCreate).not.toHaveBeenCalled();
  });
  it("checks the live reservation inside enqueue and tags the job with its epoch", async () => {
    const reservation = { commandRequestId: "request", workerId: "worker", startedAt: new Date(0), epoch: 7 };
    const input = { serverId: "srv1", commandTargetId: "target", reservation, command: "fixture", timeoutMs: 1000 };
    mocks.liveAgentRows.mockResolvedValue([{ id: "srv1" }]);
    mocks.findTarget.mockResolvedValueOnce(null);
    await expect(executeCommandWithAgent(input)).rejects.toBeInstanceOf(LeaseLostError);
    expect(mocks.agentJobCreate).not.toHaveBeenCalled();
    expect(mocks.findTarget).toHaveBeenCalledWith({
      where: {
        id: "target", serverId: "srv1", commandRequestId: "request", status: "RUNNING", startedAt: reservation.startedAt,
        commandRequest: { status: "RUNNING", workerId: "worker", executionEpoch: 7 },
      },
      select: { id: true },
    });
    mocks.findTarget.mockResolvedValueOnce({ id: "target" });
    mocks.agentJobCreate.mockResolvedValueOnce({ id: "cmd-e7-target" });
    mocks.agentJobFindUnique.mockResolvedValueOnce({ status: "COMPLETED", exitCode: 0 });
    await expect(executeCommandWithAgent(input)).resolves.toMatchObject({ exitCode: 0 });
    expect(mocks.agentJobCreate).toHaveBeenCalledWith({
      data: { id: "cmd-e7-target", serverId: "srv1", commandTargetId: "target", command: "fixture", timeoutMs: 1000 },
    });
  });
  it("keeps a lost job outcome unknown after enqueue", async () => {
    mocks.liveAgentRows.mockResolvedValueOnce([{ id: "srv1" }]);
    mocks.agentJobCreate.mockResolvedValueOnce({ id: "lost" });
    mocks.agentJobFindUnique.mockResolvedValueOnce(null);
    await expect(executeCommandWithAgent({ serverId: "srv1", command: "fixture", timeoutMs: 1000 })).rejects.toMatchObject({ name: "CommandCancellationUnconfirmedError" });
  });
  it("does not acknowledge cancellation if its database write fails", async () => {
    const controller = new AbortController();
    mocks.liveAgentRows.mockResolvedValueOnce([{ id: "srv1" }]);
    mocks.agentJobCreate.mockResolvedValueOnce({ id: "lost-control" });
    mocks.agentJobFindUnique.mockImplementationOnce(async () => { controller.abort(); return { status: "CLAIMED" }; });
    mocks.agentJobUpdateMany.mockRejectedValue(new Error("database unavailable"));
    await expect(executeCommandWithAgent({ serverId: "srv1", command: "fixture", timeoutMs: 1000, signal: controller.signal })).rejects.toMatchObject({ name: "CommandCancellationUnconfirmedError" });
  });
  it.each(["PENDING", "CLAIMED"])("waits for %s cancellation confirmation without SSH replay", async (status) => {
    const controller = new AbortController();
    mocks.liveAgentRows.mockResolvedValueOnce([{ id: "srv1" }]);
    mocks.agentJobCreate.mockResolvedValueOnce({ id: "cancel-job" });
    mocks.agentJobFindUnique.mockImplementationOnce(async () => { controller.abort(); return { status }; });
    mocks.agentJobFindUnique.mockResolvedValueOnce({ status: "CANCELLED", completedAt: new Date(), exitCode: 130 });
    mocks.agentJobUpdateMany.mockResolvedValue({ count: 1 }).mockResolvedValueOnce({ count: status === "PENDING" ? 1 : 0 });
    await expect(executeCommandWithAgent({ serverId: "srv1", command: "read status", timeoutMs: 1000, signal: controller.signal })).resolves.toMatchObject({ exitCode: 130, cancelled: true });
    expect(mocks.agentJobUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "cancel-job", serverId: "srv1", status: "PENDING" },
      data: expect.objectContaining({ status: "CANCELLED", exitCode: 130 }),
    }));
    if (status === "CLAIMED") expect(mocks.agentJobUpdateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { id: "cancel-job", serverId: "srv1", status: "CLAIMED" }, data: expect.objectContaining({ completedAt: null }),
    }));
  });
  it("reports an unconfirmed cancellation if a claimed Agent never acknowledges", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      mocks.liveAgentRows.mockResolvedValueOnce([{ id: "srv1" }]);
      mocks.agentJobCreate.mockResolvedValueOnce({ id: "lost-agent" });
      mocks.agentJobUpdateMany.mockResolvedValue({ count: 0 });
      mocks.agentJobFindUnique.mockImplementationOnce(async () => { controller.abort(); return { status: "CLAIMED" }; });
      mocks.agentJobFindUnique.mockResolvedValue({ status: "CANCELLED", completedAt: null });
      const execution = executeCommandWithAgent({ serverId: "srv1", command: "fixture", timeoutMs: 1000, signal: controller.signal });
      const rejected = expect(execution).rejects.toMatchObject({ name: "CommandCancellationUnconfirmedError" });
      await vi.advanceTimersByTimeAsync(35_001);
      await rejected;
    } finally { vi.useRealTimers(); }
  });

  it("stores only a token digest and authenticates the issued bearer token", async () => {
    mocks.serverUpdate.mockResolvedValueOnce({ id: "srv1" });
    const token = await issueServerAgentToken("srv1");
    const stored = mocks.serverUpdate.mock.calls[0]?.[0]?.data.agentTokenHash as string;
    expect(token).toMatch(/^vca_srv1_/);
    expect(stored).toMatch(/^[a-f0-9]{64}$/);
    expect(stored).not.toContain(token);

    mocks.serverFindUnique.mockResolvedValueOnce({ id: "srv1", managementMode: "AGENT", agentTokenHash: stored });
    await expect(authenticateServerAgent(token)).resolves.toMatchObject({ id: "srv1" });
  });

  it("rejects malformed, tampered, and non-Agent tokens before granting access", async () => {
    await expect(authenticateServerAgent("not-an-agent-token")).resolves.toBeNull();

    mocks.serverFindUnique.mockResolvedValueOnce({
      id: "srv1",
      managementMode: "AGENT",
      agentTokenHash: "0".repeat(64),
    });
    await expect(authenticateServerAgent("vca_srv1_abcdefghijklmnopqrstuvwxyz0123456789")).resolves.toBeNull();

    mocks.serverFindUnique.mockResolvedValueOnce({
      id: "srv1",
      managementMode: "SSH",
      agentTokenHash: "0".repeat(64),
    });
    await expect(authenticateServerAgent("vca_srv1_abcdefghijklmnopqrstuvwxyz0123456789")).resolves.toBeNull();
  });

  it("replaces NUL in Agent output, which made every resend of the result fail and silenced the node", async () => {
    mocks.liveAgentRows.mockResolvedValue([{ id: "srv1" }]);
    mocks.txJob.updateMany.mockResolvedValue({ count: 1 });
    await completeServerAgentJob({ serverId: "srv1", agentTokenHash: "digest", jobId: "job1", stdout: "a\0b", stderr: "\0", exitCode: 0 });
    for (const call of mocks.txJob.updateMany.mock.calls) {
      expect(call[0].data.stdout).toBe("a\uFFFDb");
      expect(call[0].data.stderr).toBe("\uFFFD");
    }
  });

  it("caps Agent command output before persisting it", async () => {
    mocks.liveAgentRows.mockResolvedValue([{ id: "srv1" }]);
    mocks.txJob.updateMany.mockResolvedValueOnce({ count: 1 });
    await completeServerAgentJob({
      serverId: "srv1",
      agentTokenHash: "digest",
      jobId: "job1",
      stdout: "o".repeat(8 * 1_048_576 + 10),
      stderr: "e".repeat(8 * 1_048_576 + 10),
      exitCode: 0,
    });

    const call = mocks.txJob.updateMany.mock.calls.at(-1)?.[0];
    expect(call.data.stdout).toHaveLength(8 * 1_048_576);
    expect(call.data.stderr).toHaveLength(8 * 1_048_576);
    expect(call.where).toMatchObject({ id: "job1", serverId: "srv1", status: "CANCELLED", completedAt: null });
  });

  it("distinguishes a revoked credential from a verified Agent with an empty queue", async () => {
    mocks.liveAgentRows.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: "srv1" }]);
    mocks.txJob.findFirst.mockResolvedValueOnce(null);
    await expect(claimNextServerAgentJob("srv1", "old", { includeStatus: true })).resolves.toEqual({ status: "invalid_credential" });
    expect(mocks.txJob.updateMany).not.toHaveBeenCalled();
    expect(mocks.txJob.findFirst).not.toHaveBeenCalled();
    await expect(claimNextServerAgentJob("srv1", "current", { includeStatus: true })).resolves.toEqual({ status: "idle" });
    expect(mocks.txJob.findFirst).toHaveBeenCalledOnce();
  });

  it("fences a result on the live Agent identity, in one transaction with both writes", async () => {
    mocks.liveAgentRows.mockResolvedValueOnce([]);
    await expect(completeServerAgentJob({ serverId: "srv1", agentTokenHash: "rotated", jobId: "job1", exitCode: 0 })).resolves.toBe(false);
    expect(mocks.txJob.updateMany).not.toHaveBeenCalled();
    const [strings, ...values] = mocks.liveAgentRows.mock.calls[0]!;
    const sql = (strings as string[]).join("?");
    expect(sql).toMatch(/FROM servers WHERE id = \? AND "agentTokenHash" = \?\s+AND "managementMode" = 'AGENT'\s+FOR SHARE/);
    expect(values).toEqual(["srv1", "rotated"]);

    mocks.liveAgentRows.mockResolvedValueOnce([{ id: "srv1" }]);
    mocks.txJob.updateMany.mockResolvedValue({ count: 1 });
    await expect(completeServerAgentJob({ serverId: "srv1", agentTokenHash: "digest", jobId: "job1", exitCode: 0 })).resolves.toBe(true);
    expect(mocks.txJob.updateMany).toHaveBeenCalledTimes(2);
    for (const [{ where }] of mocks.txJob.updateMany.mock.calls) {
      expect(where.OR).toEqual([{ claimTokenHash: "digest" }, { claimTokenHash: null, outcomeResolvedAt: null }]);
    }
  });

  it("compares Agent liveness on the database's UTC clock", async () => {
    mocks.liveAgentRows.mockResolvedValueOnce([]);
    await executeCommandWithAgent({ serverId: "srv1", command: "uptime", timeoutMs: 1000 });
    const [strings, ...values] = mocks.liveAgentRows.mock.calls[0]!;
    expect((strings as string[]).join("?")).not.toMatch(/now\(\)/i);
    const utc = values.filter((value) => value === DB_UTC_NOW);
    expect(utc).toHaveLength(2);
  });

  it("falls back without enqueueing when the Agent heartbeat is stale", async () => {
    mocks.liveAgentRows.mockResolvedValueOnce([]);
    await expect(executeCommandWithAgent({ serverId: "srv1", command: "uptime", timeoutMs: 1000 })).resolves.toBeNull();
    expect(mocks.agentJobCreate).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")("runs cleanup only for the installed identity, including pre-marker installations", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-generation-"));
    try {
      const run = (identity = "old", unified = false) => spawnSync("sh", ["-c", guardedLinuxAgentRemoval(identity, "printf cleanup", unified)
        .replaceAll("/run/vcontrolhub-agent-lifecycle.lock", join(dir, "lock"))
        .replaceAll("/opt/vcontrolhub-agent/install-id", join(dir, "install-id"))
        .replaceAll("/etc/vcontrolhub/agent.json", join(dir, "agent.json"))], { encoding: "utf8" });
      expect(run().stdout).toBe("cleanup");
      writeFileSync(join(dir, "install-id"), "new");
      expect(run()).toMatchObject({ status: 1, stdout: "" });
      writeFileSync(join(dir, "install-id"), "old");
      expect(run()).toMatchObject({ status: 0, stdout: "cleanup" });
      writeFileSync(join(dir, "agent.json"), JSON.stringify({ control: { token: "vca_candidate" } }));
      expect(run()).toMatchObject({ status: 1, stdout: "" });
      expect(run("mismatch", true)).toMatchObject({ status: 1, stdout: "" });
      const hash = createHash("sha256").update("vca_candidate").digest("hex");
      expect(run(hash, true)).toMatchObject({ status: 0, stdout: "cleanup" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hands both generations to an independent cleanup unit before stopping the Agent", () => {
    const cleanup = linuxAgentSelfRemoval("original");
    expect(cleanup).toContain("systemd-run --quiet --on-active=3s");
    expect(cleanup).toContain("vch-agent-update.service vch-agent.service vcontrolhub-agent.service");
    expect(cleanup).toContain("systemctl disable --now");
    expect(cleanup).toContain("rm -rf /opt/vcontrolhub-agent");
    // The updater's rollback copy goes too: an uninstall leaves no Agent binary behind.
    expect(cleanup).toContain("/etc/vcontrolhub/agent.json /usr/local/bin/vch-agent /usr/local/bin/vch-agent.prev /usr/local/bin/vch-agent-recovery");
    expect(cleanup).toContain("vch-agent-recover.service vch-agent-update.service");
    expect(cleanup.indexOf("systemctl daemon-reload")).toBeLessThan(cleanup.indexOf("VCH_AGENT_REMOVED"));
  });

  it.each(["replacement", null])("rejects a job heartbeat after the stored token hash changes to %s", async (currentHash) => {
    // The job is still CLAIMED, so a lease update without the identity check would succeed.
    mocks.agentJobUpdateMany.mockResolvedValueOnce({ count: 1 });
    mocks.txJob.updateMany.mockResolvedValueOnce({ count: 1 });
    mocks.liveAgentRows.mockImplementationOnce((sql: string[], serverId: string, hash: string) => {
      expect(sql.join("?")).toMatch(/FROM servers WHERE id = \? AND "agentTokenHash" = \?\s+AND "managementMode" = 'AGENT'\s+FOR SHARE/);
      expect([serverId, hash]).toEqual(["srv1", "original"]);
      return hash === currentHash ? [{ id: serverId }] : [];
    });
    const heartbeat = await heartbeatServerAgentJob({ serverId: "srv1", agentTokenHash: "original", jobId: "job1" });
    expect(heartbeat).toEqual({ ok: false, reason: "credential_invalidated" });
    expect(mocks.liveAgentRows).toHaveBeenCalledOnce();
    expect(mocks.txJob.updateMany).not.toHaveBeenCalled();
    expect(mocks.txJob.findUnique).not.toHaveBeenCalled();
    expect(mocks.agentJobUpdateMany).not.toHaveBeenCalled();
  });

  it("refreshes a claimed job lease and reports cancellation under the same identity lock", async () => {
    const input = { serverId: "srv1", agentTokenHash: "digest", jobId: "job1" };
    mocks.liveAgentRows.mockResolvedValue([{ id: "srv1" }]);
    mocks.txJob.updateMany.mockResolvedValueOnce({ count: 1 });
    await expect(heartbeatServerAgentJob(input)).resolves.toEqual({ ok: true, cancelled: false });
    expect(mocks.txJob.updateMany).toHaveBeenCalledWith({
      where: { id: "job1", serverId: "srv1", status: "CLAIMED", OR: [{ claimTokenHash: "digest" }, { claimTokenHash: null, outcomeResolvedAt: null }] },
      data: { leaseExpiresAt: expect.any(Date) },
    });

    mocks.txJob.updateMany.mockResolvedValueOnce({ count: 0 });
    mocks.txJob.findUnique.mockResolvedValueOnce({ serverId: "srv1", status: "CANCELLED" });
    await expect(heartbeatServerAgentJob(input)).resolves.toEqual({ ok: true, cancelled: true });
  });
});
