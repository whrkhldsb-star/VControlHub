import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  runVpsBackupJobWorkerOnce, startVpsBackupJobWorker, stopVpsBackupForTests,
} from "../vps-backup-job-worker";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";

const io = vi.hoisted(() => ({
  claimNextJob: vi.fn(), completeJob: vi.fn(), failJob: vi.fn(), failJobTerminal: vi.fn(), heartbeatJob: vi.fn(),
  run: vi.fn(), forceFail: vi.fn(), findRecord: vi.fn(), prune: vi.fn(), warn: vi.fn(),
}));
vi.mock("@/lib/job/service", () => io);
vi.mock("@/lib/logging", () => ({ createLogger: () => ({ warn: io.warn, error: vi.fn() }) }));
vi.mock("@/lib/db", () => ({
  prisma: {
    vpsBackupRecord: { findUnique: io.findRecord },
    vpsBackupSchedule: { findUnique: async () => ({ retentionDays: 30 }) },
  },
}));
vi.mock("../vps-backup-service", () => ({
  runVpsBackupRecord: io.run,
  forceFailVpsBackupRecordIfRunning: io.forceFail,
  pruneOldVpsBackupRecords: io.prune,
  VPS_BACKUP_CREATE_JOB_TYPE: "vps-backup.create",
}));

const job = { id: "job", attempts: 4, teamId: "team", payload: { recordId: "record", serverId: "server" } };
const metadata = { fileSize: "2048", checksumSha256: "abc", localPath: "/backups/record.tar.zst" };
const success = { success: true, ...metadata };

describe("VPS backup worker", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    io.claimNextJob.mockResolvedValue(job);
    io.heartbeatJob.mockResolvedValue({ count: 1 });
    io.completeJob.mockResolvedValue({ count: 1 });
    io.failJob.mockResolvedValue({ count: 1 });
    io.failJobTerminal.mockResolvedValue({ count: 1 });
    io.run.mockResolvedValue(success);
    io.findRecord.mockResolvedValue({ serverId: "server", scheduleId: "schedule" });
  });
  afterEach(() => {
    stopVpsBackupForTests();
    vi.useRealTimers();
  });

  it("waits for the first poll and skips concurrent claims until work settles", async () => {
    vi.useFakeTimers();
    const pending = Promise.withResolvers<typeof success>();
    io.run.mockReturnValueOnce(pending.promise);
    expect(startVpsBackupJobWorker()).toBe(startVpsBackupJobWorker());
    await vi.advanceTimersByTimeAsync(4_999);
    expect(io.claimNextJob).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(io.claimNextJob).toHaveBeenCalledOnce();
    pending.resolve(success);
    await vi.advanceTimersByTimeAsync(0);
    expect(io.completeJob).toHaveBeenCalledOnce();
  });

  it("does nothing when the queue is empty", async () => {
    io.claimNextJob.mockResolvedValue(null);
    await runVpsBackupJobWorkerOnce();
    expect(io.run).not.toHaveBeenCalled();
    expect(io.heartbeatJob).not.toHaveBeenCalled();
  });

  it("renews the original attempt, records the artifact and then prunes its schedule", async () => {
    await runVpsBackupJobWorkerOnce();
    const { workerId } = io.claimNextJob.mock.calls[0]![0];
    expect(io.claimNextJob).toHaveBeenCalledWith({
      workerId, types: ["vps-backup.create"], leaseMs: 1_800_000, canClaim: expect.any(Function),
    });
    expect(io.heartbeatJob).toHaveBeenCalledWith("job", workerId, expect.objectContaining({ attempts: 4, leaseMs: 1_800_000 }));
    expect(io.run).toHaveBeenCalledWith("record", {
      claim: { id: "job", workerId, attempts: 4 }, expectedTeamId: "team", expectedServerId: "server", signal: expect.any(AbortSignal),
    });
    expect(io.completeJob).toHaveBeenCalledWith("job", workerId, metadata, 4);
    expect(io.prune).toHaveBeenCalledWith("server", 30, { scheduleId: "schedule" });
    expect(io.findRecord).toHaveBeenCalledAfter(io.completeJob);
    expect(io.failJob).not.toHaveBeenCalled();
    expect(io.failJobTerminal).not.toHaveBeenCalled();
  });

  it("forwards sanitised custom paths, capped at 20", async () => {
    const paths = ["/etc", "  ", 42, ...Array.from({ length: 25 }, (_, i) => `/d${i}`)];
    io.claimNextJob.mockResolvedValue({ ...job, payload: { ...job.payload, paths } });
    await runVpsBackupJobWorkerOnce();
    expect(io.run.mock.calls[0]![1].paths).toEqual(["/etc", ...paths.slice(3, 22)]);
  });

  it("settles a missing record id terminally before dispatch", async () => {
    io.claimNextJob.mockResolvedValue({ ...job, payload: { paths: ["/etc"] } });
    await runVpsBackupJobWorkerOnce();
    expect(io.failJobTerminal).toHaveBeenCalledWith("job", expect.any(String), encodeStructuredMessage({ code: "backend.stored.vpsBackupRecordMissing" }), { attempts: 4 });
    expect(io.failJob).not.toHaveBeenCalled();
    expect(io.run).not.toHaveBeenCalled();
  });

  it("preserves the real failure after the record has been claimed", async () => {
    io.run.mockResolvedValue({ success: false, errorMessage: "SSH connection refused" });
    await runVpsBackupJobWorkerOnce();
    expect(io.failJobTerminal).toHaveBeenCalledWith("job", expect.any(String), "SSH connection refused", { attempts: 4 });
    expect(io.failJob).not.toHaveBeenCalled();
    expect(io.forceFail).not.toHaveBeenCalled();
  });

  it("rejects a malformed server binding before starting a transfer", async () => {
    io.claimNextJob.mockResolvedValue({ ...job, payload: { recordId: "record", serverId: 42 } });
    await runVpsBackupJobWorkerOnce();
    expect(io.failJobTerminal).toHaveBeenCalledWith("job", expect.any(String), encodeStructuredMessage({ code: "backend.stored.vpsMissingServer" }), { attempts: 4 });
    expect(io.run).not.toHaveBeenCalled();
  });

  it("only cleans up a thrown failure after winning the retry transition", async () => {
    io.run.mockRejectedValue(new Error("db unavailable"));
    await runVpsBackupJobWorkerOnce();
    expect(io.failJob).toHaveBeenCalledWith("job", expect.any(String), "db unavailable", { attempts: 4 });
    expect(io.forceFail).toHaveBeenCalledWith("record", encodeStructuredMessage({ code: "backend.stored.vpsWorkerFailed", params: { message: "db unavailable" } }), "job");
    expect(io.forceFail).toHaveBeenCalledAfter(io.failJob);
    expect(io.failJobTerminal).not.toHaveBeenCalled();
  });

  it.each(["completion", "retry", "terminal failure"] as const)("stops on a fenced %s", async transition => {
    if (transition === "retry") io.run.mockRejectedValue(new Error("transport"));
    if (transition === "terminal failure") io.run.mockResolvedValue({ success: false, errorMessage: "failed" });
    io.completeJob.mockResolvedValue({ count: 0 });
    io.failJob.mockResolvedValue({ count: 0 });
    io.failJobTerminal.mockResolvedValue({ count: 0 });
    await runVpsBackupJobWorkerOnce();
    expect(io.warn).toHaveBeenCalledWith("Job attempt lost ownership", { id: "job", workerId: expect.any(String), attempts: 4 });
    expect(io.completeJob).toHaveBeenCalledTimes(transition === "completion" ? 1 : 0);
    expect(io.failJob).toHaveBeenCalledTimes(transition === "retry" ? 1 : 0);
    expect(io.failJobTerminal).toHaveBeenCalledTimes(transition === "terminal failure" ? 1 : 0);
    expect(io.findRecord).not.toHaveBeenCalled();
    expect(io.forceFail).not.toHaveBeenCalled();
  });

  it("does not retry a committed backup when retention fails", async () => {
    io.prune.mockRejectedValue(new Error("prune unavailable"));
    await runVpsBackupJobWorkerOnce();
    expect(io.warn).toHaveBeenCalledOnce();
    expect(io.failJob).not.toHaveBeenCalled();
    expect(io.forceFail).not.toHaveBeenCalled();
  });

  it.each(["cancelled", "rejected", "hung"])("does not dispatch on a %s initial heartbeat", async kind => {
    vi.useFakeTimers();
    io.claimNextJob.mockResolvedValue({ ...job, leaseExpiresAt: new Date(Date.now() + 2_000) });
    if (kind === "cancelled") io.heartbeatJob.mockResolvedValue({ count: 0 });
    if (kind === "rejected") io.heartbeatJob.mockRejectedValue(new Error("offline"));
    if (kind === "hung") io.heartbeatJob.mockReturnValue(new Promise(() => {}));
    const task = runVpsBackupJobWorkerOnce();
    await vi.advanceTimersByTimeAsync(2_000);
    await task;
    expect(io.run).not.toHaveBeenCalled();
    expect(io.completeJob).not.toHaveBeenCalled();
    expect(io.failJob).not.toHaveBeenCalled();
    expect(io.forceFail).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts a live transfer on cancellation and ignores its late result", async () => {
    vi.useFakeTimers();
    const pending = Promise.withResolvers<typeof success>();
    io.run.mockReturnValue(pending.promise);
    io.heartbeatJob.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    const task = runVpsBackupJobWorkerOnce();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(io.heartbeatJob).toHaveBeenCalledTimes(2);
    expect(io.heartbeatJob.mock.calls[1]![2].attempts).toBe(4);
    expect(io.run.mock.calls[0]![1].signal.reason).toBeInstanceOf(LeaseLostError);
    pending.resolve(success);
    await task;
    expect(io.completeJob).not.toHaveBeenCalled();
    expect(io.forceFail).not.toHaveBeenCalled();
    expect(io.failJob).not.toHaveBeenCalled();
    expect(io.prune).not.toHaveBeenCalled();
  });
});
