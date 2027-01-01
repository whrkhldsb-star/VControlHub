import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { rm } from "node:fs/promises";
import { prisma } from "@/lib/db";
import { pruneTerminalJobsByType } from "@/lib/job/service";
import { notifyDownloadResult } from "@/lib/notification/service";
import { relayTempDir } from "@/lib/runtime/platform-paths";
import { downloadWriteCapacity } from "./write-capacity";

const {
  enqueueJobMock,
  claimNextJobMock,
  completeJobMock,
  failJobMock,
  failJobTerminalMock,
  heartbeatJobMock,
  executeAria2RelayDownloadMock,
  executeDirectDownloadMock,
  prismaDownloadTaskFindUniqueMock,
  decryptServerPasswordMock,
  decryptSshPrivateKeyMock,
  infoMock,
  warnMock,
  errorMock,
} = vi.hoisted(() => ({
  enqueueJobMock: vi.fn(),
  claimNextJobMock: vi.fn(),
  completeJobMock: vi.fn(),
  failJobMock: vi.fn(),
  failJobTerminalMock: vi.fn(),
  heartbeatJobMock: vi.fn(),
  executeAria2RelayDownloadMock: vi.fn(),
  executeDirectDownloadMock: vi.fn(),
  prismaDownloadTaskFindUniqueMock: vi.fn(),
  decryptServerPasswordMock: vi.fn((value: string) => `decrypted:${value}`),
  decryptSshPrivateKeyMock: vi.fn((value: string) => `decrypted:${value}`),
  infoMock: vi.fn(),
  warnMock: vi.fn(),
  errorMock: vi.fn(),
}));

const LIMITS = { maxFileBytes: null, remainingBytes: null };
const executionMocks = vi.hoisted(() => ({ loadExecutionActor: vi.fn(), executionRefusal: vi.fn() }));
vi.mock("@/lib/auth/execution-actor", () => executionMocks);
vi.mock("./write-capacity", () => ({ downloadWriteCapacity: vi.fn(async () => ({ maxFileBytes: null, remainingBytes: null })) }));
vi.mock("@/lib/notification/service", () => ({ notifyDownloadResult: vi.fn(async () => undefined) }));
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
  rm: vi.fn(async () => undefined),
}));
vi.mock("@/lib/job/service", () => ({
  enqueueJob: enqueueJobMock,
  claimNextJob: claimNextJobMock,
  completeJob: completeJobMock,
  failJob: failJobMock,
  failJobTerminal: failJobTerminalMock,
  heartbeatJob: heartbeatJobMock,
  pruneTerminalJobsByType: vi.fn(async () => ({ count: 0 })),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    $queryRaw: vi.fn(),
    $transaction(work: (tx: unknown) => unknown) { return work(this); },
    job: { updateMany: vi.fn(async () => ({ count: 1 })) },
    fileEntry: { findFirst: vi.fn(async () => null) },
    downloadTask: {
      findUnique: prismaDownloadTaskFindUniqueMock,
      findUniqueOrThrow: prismaDownloadTaskFindUniqueMock,
      update: vi.fn(),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
  },
}));

vi.mock("@/lib/ssh/ssh-key-crypto", async () => (await import("@/test/ssh-key-crypto-mock")).withStoredKeyHelpers({
  decryptServerPassword: decryptServerPasswordMock,
  decryptSshPrivateKey: decryptSshPrivateKeyMock,
}));

vi.mock("./execution", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./execution")>();
  return {
    ...actual,
    executeAria2RelayDownload: executeAria2RelayDownloadMock,
    executeDirectDownload: executeDirectDownloadMock,
  };
});

vi.mock("@/lib/logging", () => ({
  createLogger: () => ({
    info: infoMock,
    warn: warnMock,
    error: errorMock,
  }),
}));

import {
  DOWNLOAD_EXECUTION_JOB_TYPE,
  enqueueDownloadExecutionJob,
  parseDownloadExecutionJobPayload,
  runDownloadExecutionJobWorkerOnce,
  startDownloadJobWorker,
  stopDownloadJobWorkerForTests,
} from "./execution-worker";

function makeJob(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "job-dl-1",
    type: DOWNLOAD_EXECUTION_JOB_TYPE,
    payload: {
      mode: "direct",
      taskId: "task-1",
      userId: "u-1",
      requestedAt: new Date().toISOString(),
      sourceHostname: "example.com",
      sourceAddress: "93.184.216.34",
      sourcePort: 443,
    } as Prisma.JsonValue,
    attempts: 1,
    maxAttempts: 1,
    ...overrides,
  };
}

function makeTaskRow() {
  return {
    id: "task-1",
    jobId: "job-dl-1",
    serverId: "server-1",
    url: "https://example.com/file.iso",
    targetPath: "/srv/cloud/downloads",
    fileName: "file.iso",
    relayMode: false,
    maxSpeedKb: null,
    createdBy: "u-1",
    server: {
      teamId: "team-1",
      origin: "CUSTOMER",
      id: "server-1",
      operatingSystem: "LINUX",
      managementMode: "DIRECT",
      connectionType: "SSH_KEY",
      hostKeySha256: "pin",
      host: "203.0.113.10",
      port: 22,
      username: "root",
      sshKeyId: "key_1",
      password: "encrypted-password",
      storageNode: { id: "store_1", basePath: "/srv/cloud", driver: "SFTP", teamId: "team-1", host: null, port: null, username: null, hostKeySha256: null },
      sshKey: { teamId: "team-1", privateKey: "encrypted-key" },
    },
  };
}

describe("download execution durable job worker", () => {
  beforeEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    enqueueJobMock.mockResolvedValue({ id: "job-dl-enqueued" });
    executionMocks.loadExecutionActor.mockResolvedValue({ userId: "u-1", roles: ["operator"], currentTeamId: null });
    executionMocks.executionRefusal.mockResolvedValue(null);
    claimNextJobMock.mockResolvedValue(null);
    completeJobMock.mockResolvedValue({ count: 1 });
    failJobMock.mockResolvedValue({ count: 1 });
    failJobTerminalMock.mockResolvedValue({ count: 1 });
    heartbeatJobMock.mockResolvedValue({ count: 1 });
    executeAria2RelayDownloadMock.mockResolvedValue(undefined);
    executeDirectDownloadMock.mockResolvedValue(undefined);
    prismaDownloadTaskFindUniqueMock.mockResolvedValue(makeTaskRow());
    stopDownloadJobWorkerForTests();
  });

  describe("enqueueDownloadExecutionJob", () => {
    it("enqueues an aria2 relay job with the relay title", async () => {
      const result = await enqueueDownloadExecutionJob({
        mode: "aria2_relay",
        taskId: "  task-42 ",
        userId: "u-1",
      });

      expect(result).toEqual({ id: "job-dl-enqueued" });
      expect(enqueueJobMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: DOWNLOAD_EXECUTION_JOB_TYPE,
          title: "Relay download task-42",
          targetServerId: "server-1",
          payload: expect.objectContaining({
            mode: "aria2_relay",
            taskId: "task-42",
            userId: "u-1",
            requestedAt: expect.any(String),
          }),
          maxAttempts: 3,
        }),
        prisma,
      );
    });

    it("enqueues a direct download job with the direct title", async () => {
      await enqueueDownloadExecutionJob({
        mode: "direct",
        taskId: "task-7",
        serverId: "server-7",
        userId: null,
      });

      expect(enqueueJobMock).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Direct download task-7",
          targetServerId: "server-7",
          payload: expect.objectContaining({
            mode: "direct",
            taskId: "task-7",
            userId: null,
          }),
        }),
        prisma,
      );
    });

    it("rejects an empty taskId to surface caller bugs early", async () => {
      await expect(
        enqueueDownloadExecutionJob({ mode: "direct", taskId: "   " }),
      ).rejects.toThrow(/taskId/);
      expect(enqueueJobMock).not.toHaveBeenCalled();
    });
  });

  describe("parseDownloadExecutionJobPayload", () => {
    it("throws when the payload is missing the mode field", () => {
      expect(() => parseDownloadExecutionJobPayload({ taskId: "t-1" })).toThrow(/mode/);
    });

    it("throws when the mode is not aria2_relay or direct", () => {
      expect(() =>
        parseDownloadExecutionJobPayload({ mode: "weird", taskId: "t-1" }),
      ).toThrow(/mode/);
    });

    it("throws when the payload is missing the taskId field", () => {
      expect(() => parseDownloadExecutionJobPayload({ mode: "direct" })).toThrow(/taskId/);
    });

    it("returns a normalised payload for a well-formed input", () => {
      const parsed = parseDownloadExecutionJobPayload({
        mode: "aria2_relay",
        taskId: "  task-1  ",
        userId: "  u-1  ",
      });
      expect(parsed).toEqual({
        mode: "aria2_relay",
        taskId: "task-1",
        userId: "u-1",
        requestedAt: undefined,
      });
    });
  });

  describe("runDownloadExecutionJobWorkerOnce", () => {
    it("dispatches a direct download via executeDirectDownload with re-decrypted server fields", async () => {
      claimNextJobMock.mockResolvedValueOnce(makeJob());
      executeDirectDownloadMock.mockResolvedValueOnce(undefined);

      const result = await runDownloadExecutionJobWorkerOnce();

      expect(result).toBe(true);
      expect(claimNextJobMock).toHaveBeenCalledWith(
        expect.objectContaining({
          types: [DOWNLOAD_EXECUTION_JOB_TYPE],
          leaseMs: expect.any(Number),
        }),
      );
      expect(heartbeatJobMock).toHaveBeenCalledWith(
        "job-dl-1",
        expect.stringContaining(":download-execution:"),
        expect.objectContaining({ progress: expect.stringContaining("task-1") }),
      );
      expect(prismaDownloadTaskFindUniqueMock).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "task-1" } }),
      );
      expect(decryptSshPrivateKeyMock).toHaveBeenCalledWith("encrypted-key");
      expect(decryptServerPasswordMock).not.toHaveBeenCalled();
      expect(executeDirectDownloadMock).toHaveBeenCalledWith({
        taskId: "task-1",
        server: expect.objectContaining({
          host: "203.0.113.10",
          origin: "CUSTOMER",
          port: 22,
          username: "root",
          password: null,
          sshKey: { teamId: "team-1", privateKey: "decrypted:encrypted-key" },
          storageNode: { id: "store_1", basePath: "/srv/cloud" },
        }),
        url: "https://example.com/file.iso",
        targetPath: "/srv/cloud/downloads",
        fileName: "file.iso",
        userId: "u-1",
        sourceResolution: { hostname: "example.com", address: "93.184.216.34", port: 443 },
        limits: LIMITS,
        claim: expect.objectContaining({ id: "job-dl-1", attempts: 1 }),
        maxSpeedKb: null,
        signal: expect.any(AbortSignal),
      });
      expect(executeAria2RelayDownloadMock).not.toHaveBeenCalled();
      expect(completeJobMock).toHaveBeenCalledWith(
        "job-dl-1",
        expect.stringContaining(":download-execution:"),
        expect.objectContaining({
          taskId: "task-1",
          mode: "direct",
          status: "dispatched",
        }),
        1,
      );
      expect(failJobMock).not.toHaveBeenCalled();
      expect(pruneTerminalJobsByType).toHaveBeenCalledWith({
        type: DOWNLOAD_EXECUTION_JOB_TYPE, statuses: ["COMPLETED"], keepLatest: 25,
      });
    });

    it("fails a queued download when its server binding changes before dispatch", async () => {
      const task = { ...makeTaskRow(), status: "PENDING", transferManifest: { directEndpoint: "previous", phase: "queued" } };
      prismaDownloadTaskFindUniqueMock.mockResolvedValueOnce(task);
      claimNextJobMock.mockResolvedValueOnce(makeJob());
      await runDownloadExecutionJobWorkerOnce();
      expect(executeDirectDownloadMock).not.toHaveBeenCalled();
      expect(executeAria2RelayDownloadMock).not.toHaveBeenCalled();
      expect(prisma.downloadTask.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        data: { status: "FAILED", errorMessage: expect.stringContaining("backend.downloads.storageEndpointMismatch") },
      }));
    });

    it.each([{ host: "files.example" }, { port: 2022 }, { username: "files" }])("rejects a bound drive endpoint override before dispatch (%o)", async override => {
      const task = makeTaskRow();
      Object.assign(task.server.storageNode, override);
      prismaDownloadTaskFindUniqueMock.mockResolvedValueOnce(task);
      claimNextJobMock.mockResolvedValueOnce(makeJob());
      await runDownloadExecutionJobWorkerOnce();
      expect(executeDirectDownloadMock).not.toHaveBeenCalled();
      expect(executeAria2RelayDownloadMock).not.toHaveBeenCalled();
      expect(prisma.downloadTask.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        data: { status: "FAILED", errorMessage: expect.stringContaining("backend.downloads.storageEndpointMismatch") },
      }));
    });

    it.each(["completed", "deferred"])("settles a %s aria2 relay under its existing job lease", async outcome => {
      const payload = { mode: "aria2_relay", taskId: "task-2", userId: "u-2", requestedAt: new Date().toISOString() };
      claimNextJobMock.mockResolvedValueOnce(makeJob({ payload }));
      prismaDownloadTaskFindUniqueMock.mockResolvedValueOnce({
        ...makeTaskRow(), id: payload.taskId, url: "magnet:?xt=urn:btih:abcdef", relayMode: true, maxSpeedKb: 1024, fileName: null,
      });
      const deferUntil = new Date(Date.now() + 30_000);
      if (outcome === "deferred") executeAria2RelayDownloadMock.mockResolvedValueOnce({ deferUntil });

      expect(await runDownloadExecutionJobWorkerOnce()).toBe(true);
      expect(executeAria2RelayDownloadMock).toHaveBeenCalledWith({
        taskId: "task-2",
        server: expect.objectContaining({ host: "203.0.113.10", origin: "CUSTOMER" }),
        urls: ["magnet:?xt=urn:btih:abcdef"],
        targetPath: "/srv/cloud/downloads",
        fileName: null,
        maxSpeedKb: 1024,
        userId: "u-2",
        signal: expect.any(AbortSignal),
        limits: LIMITS, stagedHttp: false, claim: expect.objectContaining({ id: "job-dl-1", attempts: expect.any(Number) }),
      });
      expect(executeDirectDownloadMock).not.toHaveBeenCalled();
      if (outcome === "deferred") {
        expect(prisma.job.updateMany).toHaveBeenCalledWith({
          where: expect.objectContaining({ id: "job-dl-1", status: "RUNNING", attempts: 1 }),
          data: expect.objectContaining({ status: "PENDING", availableAt: deferUntil, attempts: 0, workerId: null }),
        });
        expect(completeJobMock).not.toHaveBeenCalled();
        expect(failJobMock).not.toHaveBeenCalled();
        return;
      }
      expect(completeJobMock).toHaveBeenCalledWith(
        "job-dl-1",
        expect.stringContaining(":download-execution:"),
        expect.objectContaining({ mode: "aria2_relay" }),
        1,
      );
    });

    it("refuses a queued download its creator may no longer run, without touching the VPS", async () => {
      claimNextJobMock.mockResolvedValueOnce(makeJob());
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([{ id: "job-dl-1" }]);
      executionMocks.executionRefusal.mockResolvedValueOnce("creator disabled");

      await runDownloadExecutionJobWorkerOnce();

      expect(executeDirectDownloadMock).not.toHaveBeenCalled();
      expect(executeAria2RelayDownloadMock).not.toHaveBeenCalled();
      expect(failJobTerminalMock).toHaveBeenCalledWith("job-dl-1", expect.any(String), "creator disabled", { attempts: 1 });
    });

    it("falls back to task.createdBy when payload userId is missing", async () => {
      claimNextJobMock.mockResolvedValueOnce(
        makeJob({
          payload: {
            mode: "direct",
            taskId: "task-3",
            requestedAt: new Date().toISOString(),
          } as Prisma.JsonValue,
        }),
      );
      prismaDownloadTaskFindUniqueMock.mockResolvedValueOnce({
        ...makeTaskRow(),
        id: "task-3",
        createdBy: "u-fallback",
      });

      await runDownloadExecutionJobWorkerOnce();

      expect(executeDirectDownloadMock).toHaveBeenCalledWith(expect.objectContaining({ taskId: "task-3", userId: "u-fallback" }));
    });

    it("skips dispatch entirely when the claim returns no job", async () => {
      claimNextJobMock.mockResolvedValueOnce(null);

      const result = await runDownloadExecutionJobWorkerOnce();

      expect(result).toBe(false);
      expect(prismaDownloadTaskFindUniqueMock).not.toHaveBeenCalled();
      expect(executeDirectDownloadMock).not.toHaveBeenCalled();
      expect(executeAria2RelayDownloadMock).not.toHaveBeenCalled();
      expect(completeJobMock).not.toHaveBeenCalled();
      expect(failJobMock).not.toHaveBeenCalled();
    });

    it("fails the job when the underlying download task row has been deleted", async () => {
      claimNextJobMock.mockResolvedValueOnce(makeJob());
      prismaDownloadTaskFindUniqueMock.mockResolvedValueOnce(null);

      const result = await runDownloadExecutionJobWorkerOnce();

      expect(result).toBe(true);
      expect(failJobTerminalMock).toHaveBeenCalledWith(
        "job-dl-1",
        expect.stringContaining(":download-execution:"),
        expect.stringContaining("task-1"),
        { attempts: 1 },
      );
      expect(executeDirectDownloadMock).not.toHaveBeenCalled();
      expect(completeJobMock).not.toHaveBeenCalled();
    });

    it("fails the job when the payload is malformed (cannot recover)", async () => {
      claimNextJobMock.mockResolvedValueOnce(
        makeJob({ payload: { mode: "direct" } as Prisma.JsonValue }),
      );

      const result = await runDownloadExecutionJobWorkerOnce();

      expect(result).toBe(true);
      expect(failJobTerminalMock).toHaveBeenCalledWith(
        "job-dl-1",
        expect.stringContaining(":download-execution:"),
        expect.stringContaining("backend.stored.downloadInvalid"),
        { attempts: 1 },
      );
      expect(executeDirectDownloadMock).not.toHaveBeenCalled();
    });

    it("records the failure on the job when the dispatch helper throws (e.g. prisma crash)", async () => {
      claimNextJobMock.mockResolvedValueOnce(makeJob());
      executeDirectDownloadMock.mockRejectedValueOnce(new Error("prisma down"));

      const result = await runDownloadExecutionJobWorkerOnce();

      expect(result).toBe(true);
      expect(failJobMock).toHaveBeenCalledWith(
        "job-dl-1",
        expect.stringContaining(":download-execution:"),
        expect.stringContaining("prisma down"),
        { attempts: 1 },
      );
      expect(completeJobMock).not.toHaveBeenCalled();
      expect(errorMock).toHaveBeenCalled();
    });

    it.each([
      { description: "cleans up unjournaled staging", transferManifest: null },
      { description: "preserves journaled staging for reconciliation", transferManifest: { version: 1, files: [] } },
    ])("notifies the owner when a quota-bound HTTP download exhausts its retries and $description", async ({ transferManifest }) => {
      const task = { ...makeTaskRow(), status: "PENDING", teamId: "team-1" };
      const limits = { maxFileBytes: null, remainingBytes: BigInt(1024) };
      claimNextJobMock.mockResolvedValueOnce(makeJob({ attempts: 3, maxAttempts: 3, teamId: task.teamId }));
      vi.mocked(downloadWriteCapacity).mockResolvedValueOnce(limits);
      prismaDownloadTaskFindUniqueMock
        .mockResolvedValueOnce(task)
        .mockResolvedValueOnce({ ...task, relayMode: true, status: "RUNNING", updatedAt: new Date(), transferManifest });
      executeAria2RelayDownloadMock.mockRejectedValueOnce(new Error("transfer interrupted"));
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([{ publishing: transferManifest !== null }]);

      await expect(runDownloadExecutionJobWorkerOnce()).resolves.toBe(true);

      expect(prisma.downloadTask.updateMany).toHaveBeenCalledWith({
        where: { id: task.id, jobId: "job-dl-1", status: "PENDING" }, data: { relayMode: true },
      });
      expect(executeAria2RelayDownloadMock).toHaveBeenCalledWith(expect.objectContaining({
        taskId: task.id, urls: [task.url], userId: task.createdBy, limits, stagedHttp: true, claim: expect.objectContaining({ attempts: 3 }),
      }));
      expect(failJobMock).toHaveBeenCalledWith("job-dl-1", expect.any(String), "transfer interrupted", { attempts: 3 });
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      expect(notifyDownloadResult).toHaveBeenCalledWith(task.createdBy, new URL(task.url).origin, "failed", expect.any(String), task.teamId);
      if (transferManifest) {
        expect(rm).not.toHaveBeenCalled();
      } else {
        expect(rm).toHaveBeenCalledWith(relayTempDir(task.id), { recursive: true, force: true });
      }
    });

    it("stops quietly when the continuous heartbeat loses the lease mid-transfer", async () => {
      vi.useFakeTimers();
      claimNextJobMock.mockResolvedValueOnce(makeJob());
      const started = Promise.withResolvers<AbortSignal>();
      executeDirectDownloadMock.mockImplementationOnce(async ({ signal }: { signal: AbortSignal }) => {
        started.resolve(signal);
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      });
      const tick = runDownloadExecutionJobWorkerOnce();
      const signal = await started.promise;
      heartbeatJobMock.mockResolvedValueOnce({ count: 0 });
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(signal.aborted).toBe(true);
      await expect(tick).resolves.toBe(true);
      expect(pruneTerminalJobsByType).not.toHaveBeenCalled();
      expect(failJobMock).not.toHaveBeenCalled();
      expect(failJobTerminalMock).not.toHaveBeenCalled();
      expect(completeJobMock).not.toHaveBeenCalled();
      expect(warnMock).toHaveBeenCalledWith(
        "Job attempt lost ownership",
        expect.objectContaining({ id: "job-dl-1", attempts: 1, workerId: expect.stringContaining(":download-execution:") }),
      );
    });

    it("admits three transfers and leaves the next job queued until a slot is free", async () => {
      const transfers = Promise.withResolvers<void>();
      executeDirectDownloadMock.mockReturnValue(transfers.promise);
      // Each transfer is the linked executor of its own task.
      prismaDownloadTaskFindUniqueMock.mockImplementation(async ({ where }: { where: { id: string } }) => ({ ...makeTaskRow(), id: where.id, jobId: where.id }));
      const job = (id: string) => makeJob({ id, payload: { ...(makeJob().payload as Prisma.JsonObject), taskId: id } });
      const running = [];
      for (const id of ["first", "second", "third"]) {
        claimNextJobMock.mockResolvedValueOnce(job(id));
        running.push(runDownloadExecutionJobWorkerOnce());
        await vi.waitFor(() => expect(executeDirectDownloadMock).toHaveBeenCalledTimes(running.length));
      }
      expect(await runDownloadExecutionJobWorkerOnce()).toBe(false);
      expect(claimNextJobMock).toHaveBeenCalledTimes(3);
      transfers.resolve();
      await expect(Promise.all(running)).resolves.toEqual([true, true, true]);
      expect(completeJobMock).toHaveBeenCalledTimes(3);
      expect(failJobMock).not.toHaveBeenCalled();
      claimNextJobMock.mockResolvedValueOnce(job("fourth"));
      expect(await runDownloadExecutionJobWorkerOnce()).toBe(true);
    });

    it("does not overlap concurrent ticks", async () => {
      let releaseClaim!: (value: unknown) => void;
      claimNextJobMock.mockImplementationOnce(
        () => new Promise((resolve) => { releaseClaim = resolve; }),
      );

      const first = runDownloadExecutionJobWorkerOnce();
      const second = await runDownloadExecutionJobWorkerOnce();
      expect(second).toBe(false);
      expect(warnMock).toHaveBeenCalledWith(
        "Skipping download execution tick because a previous tick is still running",
      );

      releaseClaim(null);
      await first;
    });

    it("keeps an outstanding claim exclusive when an earlier transfer finishes", async () => {
      let finish!: () => void;
      let releaseClaim!: (value: null) => void;
      claimNextJobMock.mockResolvedValueOnce(makeJob())
        .mockImplementationOnce(() => new Promise(resolve => { releaseClaim = resolve; }));
      executeDirectDownloadMock.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
      const transfer = runDownloadExecutionJobWorkerOnce();
      await vi.waitFor(() => expect(executeDirectDownloadMock).toHaveBeenCalledTimes(1));
      const next = runDownloadExecutionJobWorkerOnce();
      try {
        finish();
        await transfer;
        expect(await runDownloadExecutionJobWorkerOnce()).toBe(false);
        expect(claimNextJobMock).toHaveBeenCalledTimes(2);
      } finally { releaseClaim(null); await next; }
    });
  });

  describe("startDownloadJobWorker lifecycle", () => {
    it("starts once (idempotent) and logs the workerId", async () => {
      const state = await startDownloadJobWorker();
      const state2 = await startDownloadJobWorker();

      expect(state).toBe(state2);
      expect(infoMock).toHaveBeenCalledWith(
        "download execution durable job worker started",
        expect.objectContaining({
          intervalMs: expect.any(Number),
          workerId: expect.stringContaining(":download-execution:"),
        }),
      );

      stopDownloadJobWorkerForTests();
    });
  });

  // A retry mirrors the terminal result its executor saved, even if the executor threw afterwards.
  describe("idempotency guard on terminal downloadTask status", () => {
    it.each([null, "job-dl-retry"])("never dispatches for a task its link does not name (%s)", async jobId => {
      claimNextJobMock.mockResolvedValueOnce(makeJob());
      prismaDownloadTaskFindUniqueMock.mockResolvedValueOnce({ ...makeTaskRow(), jobId });

      expect(await runDownloadExecutionJobWorkerOnce()).toBe(true);
      expect(executeDirectDownloadMock).not.toHaveBeenCalled();
      expect(failJobTerminalMock).toHaveBeenCalledWith(
        "job-dl-1", expect.any(String), expect.stringContaining("backend.stored.downloadReassigned"), expect.anything(),
      );
    });

    it("completes the job without re-dispatching when the task is already COMPLETED", async () => {
      claimNextJobMock.mockResolvedValueOnce(makeJob());
      prismaDownloadTaskFindUniqueMock.mockResolvedValueOnce({
        ...makeTaskRow(),
        status: "COMPLETED",
      });

      const result = await runDownloadExecutionJobWorkerOnce();

      expect(result).toBe(true);
      expect(executeDirectDownloadMock).not.toHaveBeenCalled();
      expect(executeAria2RelayDownloadMock).not.toHaveBeenCalled();
      expect(completeJobMock).toHaveBeenCalledWith(
        "job-dl-1",
        expect.stringContaining(":download-execution:"),
        expect.objectContaining({ status: "already_completed" }),
        1,
      );
      expect(failJobMock).not.toHaveBeenCalled();
      expect(infoMock).toHaveBeenCalledWith(
        expect.stringContaining("already COMPLETED"),
        expect.objectContaining({ taskId: "task-1" }),
      );
    });

    it("fails the job without retrying when the task is already FAILED", async () => {
      claimNextJobMock.mockResolvedValueOnce(makeJob());
      prismaDownloadTaskFindUniqueMock.mockResolvedValueOnce({
        ...makeTaskRow(),
        status: "FAILED",
        errorMessage: "aria2 RPC 403: upstream rejected",
      });

      const result = await runDownloadExecutionJobWorkerOnce();

      expect(result).toBe(true);
      expect(executeDirectDownloadMock).not.toHaveBeenCalled();
      expect(executeAria2RelayDownloadMock).not.toHaveBeenCalled();
      expect(failJobTerminalMock).toHaveBeenCalledWith(
        "job-dl-1",
        expect.stringContaining(":download-execution:"),
        "aria2 RPC 403: upstream rejected",
        { attempts: 1 },);
      expect(completeJobMock).not.toHaveBeenCalled();
      expect(infoMock).toHaveBeenCalledWith(
        expect.stringContaining("already FAILED"),
        expect.objectContaining({ taskId: "task-1" }),
      );
    });

    it("fails the job without retrying when the task is CANCELLED", async () => {
      claimNextJobMock.mockResolvedValueOnce(makeJob());
      prismaDownloadTaskFindUniqueMock.mockResolvedValueOnce({
        ...makeTaskRow(),
        status: "CANCELLED",
        errorMessage: "User manually cancelled",
      });

      const result = await runDownloadExecutionJobWorkerOnce();

      expect(result).toBe(true);
      expect(executeDirectDownloadMock).not.toHaveBeenCalled();
      expect(failJobTerminalMock).toHaveBeenCalledWith(
        "job-dl-1",
        expect.stringContaining(":download-execution:"),
        "User manually cancelled",
        { attempts: 1 },);
      expect(completeJobMock).not.toHaveBeenCalled();
    });

    it("fails the job terminally when the dispatch path throws but the business row already terminal", async () => {
      claimNextJobMock.mockResolvedValueOnce(makeJob());
      prismaDownloadTaskFindUniqueMock
        .mockResolvedValueOnce(makeTaskRow())
        .mockResolvedValueOnce({
          ...makeTaskRow(),
          status: "FAILED",
          errorMessage: "exec helper inner crash",
        });
      executeDirectDownloadMock.mockRejectedValueOnce(new Error("dispatch crashed"));

      const result = await runDownloadExecutionJobWorkerOnce();

      expect(result).toBe(true);
      // Even though execute* threw, the business row already reached
      // FAILED, so we mirror that without scheduling a retry.
      expect(failJobTerminalMock).toHaveBeenCalledWith(
        "job-dl-1",
        expect.stringContaining(":download-execution:"),
        "exec helper inner crash",
        { attempts: 1 },);
      expect(completeJobMock).not.toHaveBeenCalled();
      expect(infoMock).toHaveBeenCalledWith(
        expect.stringContaining("threw but the business row already reached a terminal state"),
        expect.objectContaining({ taskId: "task-1", businessStatus: "FAILED" }),
      );
    });
  });
});

describe("the pinned source of a queued download", () => {
  const payload = (sourcePort: number) => ({ mode: "direct", taskId: "t-1", sourceHostname: "files.example.com", sourceAddress: "93.184.216.34", sourcePort });

  it("[P3-9] keeps a web server's port with the pinned address", () => {
    expect(parseDownloadExecutionJobPayload(payload(8443)).sourceResolution).toEqual({ hostname: "files.example.com", address: "93.184.216.34", port: 8443 });
  });

  it("[P3-9] drops a pin naming another protocol's port, so the download is resolved and checked again", () => {
    expect(parseDownloadExecutionJobPayload(payload(25)).sourceResolution).toBeUndefined();
  });
});
