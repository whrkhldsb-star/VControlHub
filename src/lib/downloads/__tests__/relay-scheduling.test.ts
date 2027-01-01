import type { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Aria2Status } from "@/lib/aria2/service";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { executeAria2RelayDownload } from "../execution";
import { liveRelayProgress } from "../relay-scheduling";
import { prepareTrackerEgress } from "../tracker-egress";
import { relayPauseReceipt } from "../transfer-manifest";

const { db, daemon, cleanup } = vi.hoisted(() => ({
  db: {
    downloadTask: { findUnique: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    job: { fields: { maxAttempts: "maxAttempts" }, findFirst: vi.fn(async (): Promise<{ id: string } | null> => ({ id: "next" })) },
    $queryRaw: vi.fn(async () => [{ id: "job" }]),
    async $transaction(work: (tx: unknown) => unknown) {
      const before = { ...task };
      try { return await work(this); }
      catch (error) {
        task = before;
        throw error;
      }
    },
  },
  daemon: {
    ensureAria2Daemon: vi.fn(), changeOption: vi.fn(), tellStatus: vi.fn(),
    addUri: vi.fn(), pauseDownload: vi.fn(async () => metadata.gid), unpauseDownload: vi.fn(), removeDownload: vi.fn(),
  },
  cleanup: vi.fn(async () => undefined),
}));
vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("../tracker-egress", { spy: true });
vi.mock("@/lib/concurrency/advisory-lock", async original => ({
  ...await original<typeof import("@/lib/concurrency/advisory-lock")>(),
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));
vi.mock("@/lib/aria2/service", async original => ({
  ...await original<typeof import("@/lib/aria2/service")>(), ...daemon,
}));
vi.mock("@/lib/notification/service", () => ({ notifyDownloadResult: vi.fn() }));
vi.mock("fs/promises", async original => {
  const fs = await original<typeof import("fs/promises")>();
  return { ...fs, default: {
    ...fs, mkdir: vi.fn(), rm: cleanup, statfs: vi.fn(async () => ({ bavail: 1e8, bsize: 4096 })),
  } };
});

const metadata: Aria2Status = {
  gid: "1234567890abcdef", status: "active", connections: "0", numSeeders: "0",
  totalLength: "0", completedLength: "0", uploadLength: "0", downloadSpeed: "0", uploadSpeed: "0",
  files: [{ index: "1", path: "[METADATA]fixture", length: "0", completedLength: "0", selected: "true", uris: [] }],
};
const content: Aria2Status = {
  ...metadata, gid: "abcdef0123456789", following: metadata.gid, totalLength: "100",
  files: [{ ...metadata.files[0]!, path: "fixture.iso", length: "100" }],
  bittorrent: { announceList: [], comment: "", info: { name: "fixture.iso" } },
};

function execute(limits?: { maxFileBytes: bigint | null; remainingBytes: bigint | null }) {
  return executeAria2RelayDownload({
    taskId: "task", claim: { id: "job", workerId: "worker", attempts: 1 }, limits,
    urls: ["magnet:?xt=urn:btih:" + "a".repeat(40)], targetPath: "/target",
    server: {
      id: "server", origin: "PLATFORM", host: "example.org", port: 22, username: "user", operatingSystem: "LINUX",
      managementMode: "DIRECT", connectionType: "PASSWORD", sshKeyId: null, password: null, hostKeySha256: "pin",
    },
  });
}

type Task = {
  aria2Gid: string;
  status: string;
  transferManifest: { phase?: string; deadline?: number; pausedUntil?: number; metadataGid?: string; receivedBytes?: string };
  completedBytes?: string;
  updatedAt: Date;
  progress?: string;
};
let task: Task;

async function stopPolling(running: ReturnType<typeof execute>) {
  task.status = "CANCELLED";
  await vi.runAllTimersAsync();
  await running;
}

beforeEach(() => {
  vi.useFakeTimers();
  task = {
    aria2Gid: metadata.gid, status: "RUNNING", updatedAt: new Date(),
    transferManifest: { phase: "dispatched", deadline: Date.now() + 7_200_000 },
  };
  db.downloadTask.findUnique.mockImplementation(async () => ({ ...task }));
  db.downloadTask.updateMany.mockImplementation(async ({ where, data }: Prisma.DownloadTaskUpdateManyArgs) => {
    if ((where?.aria2Gid !== undefined && where.aria2Gid !== task.aria2Gid) || (where?.status && where.status !== task.status)) return { count: 0 };
    if (where?.transferManifest && "equals" in where.transferManifest && where.transferManifest.equals !== task.transferManifest) return { count: 0 };
    Object.assign(task, data, { updatedAt: new Date() });
    return { count: 1 };
  });
  db.downloadTask.update.mockImplementation(async ({ data }) => Object.assign(task, data));
  daemon.tellStatus.mockResolvedValue(metadata);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("magnet relay scheduling", () => {
  it.each(["active", "waiting"] as const)("yields a zero-byte %s magnet after two minutes and keeps its deadline", async status => {
    daemon.tellStatus.mockResolvedValue({ ...metadata, status });
    const deadline = task.transferManifest.deadline;
    const firstTurnEnds = Date.now() + 120_000;
    const first = execute();
    await vi.advanceTimersByTimeAsync(119_999);
    expect(daemon.pauseDownload).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    await expect(first).resolves.toEqual({ deferUntil: new Date(firstTurnEnds + 30_000) });
    expect(task).toMatchObject({
      status: "RUNNING", aria2Gid: metadata.gid, transferManifest: { phase: "metadataWait", deadline },
    });
    expect(db.job.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        type: "download.execute", id: { not: "job" }, attempts: { lt: db.job.fields.maxAttempts },
        OR: [
          { status: "PENDING", availableAt: { lte: new Date(firstTurnEnds) } },
          { status: "RUNNING", leaseExpiresAt: { lt: new Date(firstTurnEnds) } },
        ],
        downloadTask: { is: { OR: expect.arrayContaining([{ status: "PENDING", aria2Gid: null }, { status: "RUNNING" }]) } },
      }),
    }));
    expect(daemon.pauseDownload).toHaveBeenCalledWith(metadata.gid);

    await vi.advanceTimersByTimeAsync(30_000);
    daemon.tellStatus.mockResolvedValue({ ...metadata, status: "paused" });
    const next = execute();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(daemon.unpauseDownload).toHaveBeenCalledWith(metadata.gid);
    expect(task.transferManifest).toEqual({ phase: "dispatched", deadline });
    expect(daemon.addUri).not.toHaveBeenCalled();
    expect(daemon.removeDownload).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
    await stopPolling(next);
  });

  it("rotates an idle HTTP-tracker magnet and rebinds its callback before wakeup", async () => {
    const close = vi.fn();
    const callback = {
      uris: [], options: { "bt-exclude-tracker": "*", "bt-tracker": "http://127.0.0.1:12345/announce" }, close,
    };
    vi.mocked(prepareTrackerEgress).mockResolvedValue(callback);
    const running = execute();
    await vi.advanceTimersByTimeAsync(125_000);
    await expect(running).resolves.toMatchObject({ deferUntil: expect.any(Date) });
    expect(daemon.pauseDownload).toHaveBeenCalledExactlyOnceWith(metadata.gid);
    expect(close).toHaveBeenCalledOnce();
    daemon.tellStatus.mockResolvedValue({ ...metadata, status: "paused" });
    const reclaimed = execute();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(prepareTrackerEgress).toHaveBeenLastCalledWith(expect.any(Array), undefined, metadata.gid);
    expect(daemon.changeOption).toHaveBeenLastCalledWith(metadata.gid, callback.options);
    expect(daemon.changeOption.mock.invocationCallOrder.at(-1)).toBeLessThan(daemon.unpauseDownload.mock.invocationCallOrder[0]!);
    await stopPolling(reclaimed);
  });

  it.each(["EADDRINUSE", "EAGAIN"])("defers a callback rebind on %s without deleting the original GID or data", async code => {
    task.transferManifest.phase = "resumePending";
    daemon.tellStatus.mockResolvedValue({ ...metadata, status: "paused" });
    vi.mocked(prepareTrackerEgress).mockRejectedValueOnce(Object.assign(new Error("Callback unavailable"), { code }));
    await expect(execute()).resolves.toMatchObject({ deferUntil: expect.any(Date) });
    expect(task).toMatchObject({ status: "RUNNING", aria2Gid: metadata.gid, transferManifest: { phase: "resumePending" } });
    expect(daemon.changeOption).not.toHaveBeenCalled();
    expect(daemon.unpauseDownload).not.toHaveBeenCalled();
    expect(daemon.removeDownload).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
  });

  it("releases the slot and callback on user pause, then binds the replacement before resuming", async () => {
    const close = vi.fn();
    const callback = {
      uris: [], options: { "bt-exclude-tracker": "*", "bt-tracker": "http://127.0.0.1:12345/announce" }, close,
    };
    vi.mocked(prepareTrackerEgress).mockResolvedValueOnce(callback);
    const active = execute();
    await vi.advanceTimersByTimeAsync(5_000);
    task.status = "PENDING";
    task.transferManifest = relayPauseReceipt(task.transferManifest, Date.now() + 86_400_000);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(active).resolves.toMatchObject({ deferUntil: expect.any(Date) });
    expect(close).toHaveBeenCalledOnce();
    expect(daemon.unpauseDownload).not.toHaveBeenCalled();

    task.status = "RUNNING";
    task.transferManifest.phase = "resumePending";
    const replacement = { ...callback, close: vi.fn() };
    vi.mocked(prepareTrackerEgress).mockResolvedValueOnce(replacement);
    daemon.tellStatus.mockResolvedValue({ ...metadata, status: "paused" });
    const resumed = execute();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(daemon.changeOption).toHaveBeenLastCalledWith(metadata.gid, replacement.options);
    expect(daemon.changeOption.mock.invocationCallOrder.at(-1)).toBeLessThan(daemon.unpauseDownload.mock.invocationCallOrder[0]!);
    expect(daemon.unpauseDownload).toHaveBeenCalledExactlyOnceWith(metadata.gid);
    expect(task.transferManifest.phase).toBe("dispatched");
    expect(task.transferManifest.pausedUntil).toBeUndefined();
    await stopPolling(resumed);
  });

  it("leaves a rejected manual resume paused and retryable, even after refreshing its progress", async () => {
    const pausedUntil = Date.now() + 60_000;
    task.transferManifest = { phase: "resumePending", pausedUntil, deadline: Date.now() + 7_200_000 };
    const paused = { ...metadata, status: "paused" as const };
    daemon.tellStatus.mockResolvedValue(paused);
    daemon.unpauseDownload.mockRejectedValueOnce(new Error("RPC rejected"));
    const running = execute();
    await vi.runAllTimersAsync();
    await expect(running).resolves.toMatchObject({ deferUntil: expect.any(Date) });
    expect(task).toMatchObject({ status: "PENDING", transferManifest: { phase: "resumeFailed", pausedUntil } });
    expect(task.progress).toBe(encodeStructuredMessage({ code: "apiDownloads.unpauseFailed" }));
    expect(liveRelayProgress(task, paused)).toBe(task.progress);
    expect(daemon.removeDownload).not.toHaveBeenCalled();
  });

  it("checks the destination quota before resuming a paused payload", async () => {
    task.aria2Gid = content.gid;
    task.transferManifest = { phase: "resumePending", metadataGid: metadata.gid, pausedUntil: Date.now() + 60_000 };
    daemon.tellStatus.mockResolvedValue({ ...content, status: "paused" });
    const running = execute({ maxFileBytes: null, remainingBytes: BigInt(50) });
    await vi.runAllTimersAsync();
    await running;
    expect(task.status).toBe("FAILED");
    expect(daemon.unpauseDownload).not.toHaveBeenCalled();
    expect(daemon.removeDownload).toHaveBeenCalledWith(content.gid, true);
  });

  it("ignores stale wakeup data when another pause and resume replace the request", async () => {
    task.transferManifest.phase = "resumePending";
    daemon.tellStatus.mockResolvedValueOnce({ ...metadata, status: "paused" }).mockImplementationOnce(async () => {
      task.transferManifest = { phase: "resumePending", pausedUntil: Date.now() + 60_000 };
      return { ...metadata, status: "paused" };
    });
    const running = execute();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(daemon.unpauseDownload).not.toHaveBeenCalled();
    expect(task.transferManifest.phase).toBe("resumePending");
    await stopPolling(running);
  });

  it("keeps polling when the user holds the control lock during rotation", async () => {
    vi.mocked(acquireAdvisoryLock).mockRejectedValueOnce(new Error("lock busy"));
    const running = execute();
    await vi.advanceTimersByTimeAsync(125_000);
    expect(task.status).toBe("RUNNING");
    expect(daemon.removeDownload).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
    await stopPolling(running);
  });

  it.each([
    { reason: "no other queued job", status: metadata, queued: false },
    { reason: "partial metadata", status: { ...metadata, completedLength: "1", totalLength: "500" }, queued: true },
    { reason: "the payload waiting for its first byte", status: content, queued: true },
  ])("keeps its turn with $reason", async ({ status, queued }) => {
    if (!queued) db.job.findFirst.mockResolvedValue(null);
    if (status.following) {
      task.aria2Gid = status.gid;
      task.transferManifest.metadataGid = status.following;
    }
    daemon.tellStatus.mockResolvedValue(status);
    const running = execute();
    await vi.advanceTimersByTimeAsync(125_000);
    expect(task.status).toBe("RUNNING");
    expect(task.completedBytes).toBe(status.completedLength);
    expect(daemon.pauseDownload).not.toHaveBeenCalled();
    await stopPolling(running);
  });

  it("releases a user-paused job without touching the engine or waking it on reclaim", async () => {
    task.status = "PENDING";
    task.transferManifest = relayPauseReceipt({ ...task.transferManifest, phase: "metadataWait" }, Date.now() + 86_400_000);
    const running = execute();
    await vi.runAllTimersAsync();
    await expect(running).resolves.toMatchObject({ deferUntil: expect.any(Date) });
    expect(task.transferManifest.phase).toBe("dispatched");
    expect(daemon.tellStatus).not.toHaveBeenCalled();
    expect(daemon.unpauseDownload).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
  });

  it("honours a manual pause that wins the race with automatic wakeup", async () => {
    task.transferManifest.phase = "metadataWait";
    daemon.tellStatus.mockResolvedValueOnce({ ...metadata, status: "paused" }).mockImplementationOnce(async () => {
      task.status = "PENDING";
      task.transferManifest = relayPauseReceipt(task.transferManifest, Date.now() + 86_400_000);
      return { ...metadata, status: "paused" };
    });
    const running = execute();
    await vi.runAllTimersAsync();
    await expect(running).resolves.toMatchObject({ deferUntil: expect.any(Date) });
    expect(task.status).toBe("PENDING");
    expect(daemon.unpauseDownload).not.toHaveBeenCalled();
  });

  it("refuses to wake a waiting GID after its lease is lost", async () => {
    task.transferManifest.phase = "metadataWait";
    daemon.tellStatus.mockResolvedValue({ ...metadata, status: "paused" });
    const rejected = expect(execute()).rejects.toBeInstanceOf(LeaseLostError);
    await vi.advanceTimersByTimeAsync(0);
    db.$queryRaw.mockResolvedValue([]);
    await vi.advanceTimersByTimeAsync(5_000);
    await rejected;
    expect(task.transferManifest.phase).toBe("metadataWait");
    expect(daemon.unpauseDownload).not.toHaveBeenCalled();
    expect(daemon.removeDownload).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
  });

  it("retries a transient unpause failure without losing the waiting GID or its deadline", async () => {
    task.transferManifest.phase = "metadataWait";
    const deadline = task.transferManifest.deadline;
    daemon.tellStatus.mockResolvedValue({ ...metadata, status: "paused" });
    daemon.unpauseDownload.mockRejectedValueOnce(new Error("RPC temporarily unavailable"));
    const running = execute();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(daemon.unpauseDownload).toHaveBeenCalledTimes(1);
    expect(task).toMatchObject({
      status: "RUNNING", aria2Gid: metadata.gid, transferManifest: { phase: "metadataWait", deadline },
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(daemon.unpauseDownload).toHaveBeenNthCalledWith(2, metadata.gid);
    expect(task.transferManifest).toEqual({ phase: "dispatched", deadline });
    expect(daemon.removeDownload).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
    await stopPolling(running);
  });

  it("does not reset metadata expiry when reclaiming a deferred job", async () => {
    task.transferManifest = { phase: "metadataWait", deadline: Date.now() + 2_000 };
    daemon.tellStatus.mockResolvedValue({ ...metadata, status: "paused" });
    const running = execute();
    await vi.runAllTimersAsync();
    await running;
    expect(task.status).toBe("FAILED");
    expect(daemon.unpauseDownload).not.toHaveBeenCalled();
    expect(daemon.removeDownload).toHaveBeenCalledWith(metadata.gid, true);
  });

  it("adopts the payload if metadata completes as the scheduler tries to pause it", async () => {
    daemon.pauseDownload.mockImplementationOnce(async () => {
      daemon.tellStatus.mockImplementation(async gid => gid === metadata.gid
        ? { ...metadata, status: "complete", followedBy: [content.gid] }
        : content);
      throw new Error("Metadata already complete");
    });
    const running = execute();
    await vi.advanceTimersByTimeAsync(125_000);
    expect(task).toMatchObject({
      status: "RUNNING", aria2Gid: content.gid, transferManifest: { phase: "dispatched", metadataGid: metadata.gid },
    });
    expect(daemon.unpauseDownload).not.toHaveBeenCalled();
    expect(daemon.removeDownload).not.toHaveBeenCalled();
    await stopPolling(running);
  });

  it("follows the payload and keeps downloading beyond two hours while bytes advance", async () => {
    daemon.tellStatus.mockImplementation(async gid => gid === metadata.gid
      ? { ...metadata, status: "complete", followedBy: [content.gid] }
      : content);
    const running = execute();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(task.aria2Gid).toBe(content.gid);
    expect(task.transferManifest.metadataGid).toBe(metadata.gid);
    daemon.tellStatus.mockResolvedValue({ ...content, completedLength: "20" });
    await vi.advanceTimersByTimeAsync(3_600_000);
    daemon.tellStatus.mockResolvedValue({ ...content, completedLength: "30" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(task).toMatchObject({ status: "RUNNING", completedBytes: "30" });
    expect(daemon.removeDownload).not.toHaveBeenCalled();
    expect(daemon.pauseDownload).not.toHaveBeenCalled();
    await stopPolling(running);
  });

  it("remembers a payload high-water mark through lower counters, UI refreshes, and worker reclaim", async () => {
    task.aria2Gid = content.gid;
    task.transferManifest.metadataGid = metadata.gid;
    daemon.tellStatus.mockResolvedValue({ ...content, completedLength: "50" });
    const first = execute();
    await vi.advanceTimersByTimeAsync(5_000);
    const deadline = task.transferManifest.deadline!;
    expect(task.transferManifest.receivedBytes).toBe("50");
    daemon.tellStatus.mockResolvedValue({ ...content, completedLength: "10" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(task.transferManifest).toMatchObject({ receivedBytes: "50", deadline });
    await stopPolling(first);

    vi.setSystemTime(deadline + 1);
    task.status = "RUNNING";
    task.completedBytes = "50";
    task.updatedAt = new Date();
    daemon.tellStatus.mockResolvedValue({ ...content, completedLength: "50" });
    const reclaimed = execute();
    await vi.advanceTimersByTimeAsync(5_000);
    await reclaimed;
    expect(task.status).toBe("FAILED");
    expect(daemon.removeDownload).toHaveBeenCalledExactlyOnceWith(content.gid, true);
  });

  it("accepts progress since the last worker before expiring a slow payload", async () => {
    task.aria2Gid = content.gid;
    task.transferManifest = { phase: "dispatched", metadataGid: metadata.gid, receivedBytes: "10", deadline: Date.now() - 1 };
    task.completedBytes = "11"; // a newer UI sample is not the worker's baseline
    daemon.tellStatus.mockResolvedValue({ ...content, completedLength: "11" });
    const running = execute();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(task.transferManifest).toMatchObject({ receivedBytes: "11", deadline: Date.now() + 7_200_000 });
    expect(daemon.removeDownload).not.toHaveBeenCalled();
    await stopPolling(running);
  });
});
