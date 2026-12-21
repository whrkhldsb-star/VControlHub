import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Coverage for the background DownloadTask reconciler. It must NEVER fail a task
 * on updatedAt staleness alone (a large unwatched direct download has a stale
 * row while curl is still writing) — it only transitions on a definitive remote
 * answer, or after a generous unreachable window.
 */

const prismaMock = {
  $queryRaw: vi.fn(),
  $executeRaw: vi.fn(async () => 0),
  $transaction: vi.fn(),
  downloadTask: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
  },
};
vi.mock("@/lib/db", () => ({ prisma: prismaMock }));

const ssh = {
  execRemoteCommand: vi.fn(async () => ({ stdout: "RUNNING\n0", exitCode: 0 })),
  buildSshParamsFromServer: vi.fn(async () => ({ host: "h", port: 22, username: "u" })),
};
vi.mock("@/lib/ssh/client", () => ssh);

const aria2 = {
  ensureAria2Daemon: vi.fn(async () => undefined),
  tellStatus: vi.fn(async () => ({ status: "active" })),
};
vi.mock("@/lib/aria2/service", () => aria2);

const helpers = {
  indexDownloadedFileEntry: vi.fn(async () => undefined),
  deriveDownloadFileNameFromUrl: vi.fn(() => "derived.bin"),
  relativePathFromDownloadTarget: () => "dl/derived.bin",
};
vi.mock("@/lib/storage/archive-access", () => ({ assertNotRecycled: vi.fn() }));
vi.mock("@/lib/downloads/publication-lock", () => ({ lockDownloadPublication: vi.fn(async () => Object.assign(vi.fn(), { assertHeld: vi.fn(), signal: new AbortController().signal })) }));
vi.mock("@/lib/downloads/helpers", () => helpers);
vi.mock("@/lib/logging", async original => ({
  ...await original<typeof import("@/lib/logging")>(),
  logError: vi.fn(),
}));

const { reconcileStaleRunningDownloadTasks, resetReconcileCursorForTests } = await import("../reconcile");
const { directEndpointIdentity } = await import("../direct-identity");

const baseServer = {
  id: "server-1",
  host: "h", port: 22, username: "u", sshKeyId: null, password: null, hostKeySha256: "ab",
  sshKey: { privateKey: "k" }, storageNode: { id: "node-1", basePath: "/data" },
};

function directRow(over: Record<string, unknown> = {}) {
  return {
    id: "t-direct", url: "http://x/f.bin", fileName: null, targetPath: "/data/dl",
    pid: 4321, aria2Gid: null, status: "RUNNING",
    updatedAt: new Date(Date.now() - 20 * 60_000), server: baseServer,
    // The launch receipt the worker records when it claims the task.
    transferManifest: { directEndpoint: directEndpointIdentity(baseServer), phase: "dispatched", cleanupComplete: true, receiptVersion: 2 },
    ...over,
  };
}
function relayRow(over: Record<string, unknown> = {}) {
  return {
    id: "t-relay", url: "http://x/f.bin", fileName: null, targetPath: "/data/dl",
    pid: null, aria2Gid: "gid-1", status: "RUNNING",
    updatedAt: new Date(Date.now() - 4 * 60 * 60_000), server: baseServer, ...over,
  };
}

/**
 * The reconciler reads candidate ids first, then the chosen rows in full:
 * both reads answer with the same fixture rows.
 */
function queueStaleTasks(rows: Array<Record<string, unknown>>) {
  prismaMock.downloadTask.findMany.mockResolvedValueOnce(rows);
  if (rows.length > 0) prismaMock.downloadTask.findMany.mockResolvedValueOnce(rows);
}

beforeEach(() => {
  vi.clearAllMocks();
  resetReconcileCursorForTests();
  prismaMock.$transaction.mockImplementation(async (callback) => callback(prismaMock));
  prismaMock.$queryRaw.mockImplementation(async (sql: TemplateStringsArray) => sql.join("?").includes("FOR SHARE OF s, n")
    ? [{ ...baseServer, nodeId: baseServer.storageNode.id, basePath: baseServer.storageNode.basePath }] : [{ publishing: false }]);
  prismaMock.downloadTask.updateMany.mockResolvedValue({ count: 1 });
  ssh.buildSshParamsFromServer.mockResolvedValue({ host: "h", port: 22, username: "u" });
});

describe("reconcileStaleRunningDownloadTasks — direct", () => {
  it("does not probe or index a different drive after the server is rebound", async () => {
    queueStaleTasks([directRow({ directStorageNodeId: "original-drive" }), relayRow({ directStorageNodeId: "original-drive" })]);
    // A direct launch stays bound to the endpoint it recorded; a relay that has not published fails.
    expect(await reconcileStaleRunningDownloadTasks()).toEqual({ completed: 0, failed: 1, ids: ["t-relay"] });
    expect(ssh.execRemoteCommand).not.toHaveBeenCalled();
    expect(helpers.indexDownloadedFileEntry).not.toHaveBeenCalled();
  });

  it("publishes a ready direct download before committing its index", async () => {
    queueStaleTasks([directRow()]);
    ssh.execRemoteCommand.mockResolvedValueOnce({ stdout: "READY\n12345\n/data/dl/f.bin", exitCode: 0 }).mockResolvedValueOnce({ stdout: "PUBLISHED", exitCode: 0 });

    const res = await reconcileStaleRunningDownloadTasks();

    expect(res.completed).toBe(1);
    const call = prismaMock.downloadTask.updateMany.mock.calls[0]![0] as { where: { status: string }; data: { status: string } };
    expect(call.where.status).toBe("RUNNING");
    expect(call.data.status).toBe("COMPLETED");
    expect(helpers.indexDownloadedFileEntry).toHaveBeenCalledTimes(1);
    expect(helpers.indexDownloadedFileEntry).toHaveBeenCalledWith(expect.anything(), prismaMock);
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
  });

  it("never publishes a direct download that carries no launch receipt", async () => {
    queueStaleTasks([directRow({ transferManifest: null })]);
    ssh.execRemoteCommand.mockResolvedValueOnce({ stdout: "READY\n12345\n/data/dl/f.bin", exitCode: 0 });
    expect(await reconcileStaleRunningDownloadTasks()).toEqual({ completed: 0, failed: 0, ids: [] });
    expect(ssh.execRemoteCommand).toHaveBeenCalledTimes(1);
    expect(helpers.indexDownloadedFileEntry).not.toHaveBeenCalled();
  });

  it("never completes a direct download from a receipt in the host's shared /tmp", async () => {
    queueStaleTasks([directRow()]);
    ssh.execRemoteCommand.mockResolvedValueOnce({ stdout: "LEGACY_COMPLETED\n7", exitCode: 0 });
    expect((await reconcileStaleRunningDownloadTasks()).completed).toBe(0);
    expect(helpers.indexDownloadedFileEntry).not.toHaveBeenCalled();
    expect(ssh.execRemoteCommand).toHaveBeenCalledWith(expect.objectContaining({ command: expect.not.stringContaining(".pid.exit") }));
  });

  it("refuses to publish when the endpoint changed after the readiness probe", async () => {
    queueStaleTasks([directRow()]);
    ssh.execRemoteCommand.mockResolvedValueOnce({ stdout: "READY\n3", exitCode: 0 });
    prismaMock.$queryRaw.mockResolvedValueOnce([{ ...baseServer, host: "new-endpoint", nodeId: baseServer.storageNode.id, basePath: baseServer.storageNode.basePath }]);
    expect(await reconcileStaleRunningDownloadTasks()).toEqual({ completed: 0, failed: 0, ids: [] });
    expect(ssh.execRemoteCommand).toHaveBeenCalledTimes(1);
    expect(helpers.indexDownloadedFileEntry).not.toHaveBeenCalled();
  });

  it("does not report completion when indexing rejects the transaction", async () => {
    queueStaleTasks([directRow()]);
    ssh.execRemoteCommand.mockResolvedValueOnce({ stdout: "COMPLETED\n12345\n/data/dl/f.bin", exitCode: 0 });
    ssh.execRemoteCommand.mockResolvedValueOnce({ stdout: "PUBLISHED", exitCode: 0 });
    helpers.indexDownloadedFileEntry.mockRejectedValueOnce(new Error("index unavailable"));
    expect(await reconcileStaleRunningDownloadTasks()).toEqual({ completed: 0, failed: 0, ids: [] });
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
  });

  it("does not index after a concurrent cancellation wins the status update", async () => {
    queueStaleTasks([directRow()]);
    ssh.execRemoteCommand.mockResolvedValueOnce({ stdout: "COMPLETED\n0\n/data/dl/f.bin", exitCode: 0 });
    prismaMock.downloadTask.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await reconcileStaleRunningDownloadTasks()).toEqual({ completed: 0, failed: 0, ids: [] });
    expect(ssh.execRemoteCommand).toHaveBeenCalledTimes(1);
    expect(helpers.indexDownloadedFileEntry).not.toHaveBeenCalled();
  });

  it("leaves a direct download whose pid is still alive untouched", async () => {
    queueStaleTasks([directRow()]);
    ssh.execRemoteCommand.mockResolvedValueOnce({ stdout: "RUNNING\n0", exitCode: 0 });

    const res = await reconcileStaleRunningDownloadTasks();

    expect(res.completed).toBe(0);
    expect(res.failed).toBe(0);
    // Seen alive: only the stale-window timestamp moves; status and errors stay.
    expect(prismaMock.downloadTask.updateMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.downloadTask.updateMany).toHaveBeenCalledWith({ where: { id: "t-direct", status: "RUNNING", updatedAt: expect.any(Date) }, data: { completedBytes: "0", downloadSpeed: "0", updatedAt: expect.any(Date) } });
  });

  it("fails a direct download whose remote process failed", async () => {
    queueStaleTasks([directRow()]);
    ssh.execRemoteCommand.mockResolvedValueOnce({ stdout: "FAILED\n0", exitCode: 0 });

    const res = await reconcileStaleRunningDownloadTasks();

    expect(res.failed).toBe(1);
    const call = prismaMock.downloadTask.updateMany.mock.calls[0]![0] as { data: { status: string } };
    expect(call.data.status).toBe("FAILED");
  });

  it("does NOT fail a direct download on a transient SSH error within the window", async () => {
    queueStaleTasks([directRow()]);
    ssh.execRemoteCommand.mockRejectedValueOnce(new Error("connect ETIMEDOUT"));

    const res = await reconcileStaleRunningDownloadTasks();

    expect(res.failed).toBe(0);
    expect(prismaMock.downloadTask.updateMany).not.toHaveBeenCalled();
  });

  it("lets a newer live probe win against an expired snapshot", async () => {
    const updatedAt = new Date(Date.now() - 7 * 60 * 60_000);
    queueStaleTasks([directRow({ updatedAt })]);
    ssh.execRemoteCommand.mockRejectedValueOnce(new Error("probe unavailable")).mockResolvedValueOnce({ stdout: "RUNNING\n4", exitCode: 0 });
    prismaMock.downloadTask.findFirst.mockResolvedValueOnce(directRow({ updatedAt: new Date() }));
    prismaMock.downloadTask.updateMany.mockResolvedValueOnce({ count: 0 });
    expect((await reconcileStaleRunningDownloadTasks()).failed).toBe(0);
    expect(ssh.execRemoteCommand).toHaveBeenCalledTimes(2);
    expect(prismaMock.downloadTask.updateMany).toHaveBeenCalledWith({
      where: { id: "t-direct", status: "RUNNING", updatedAt }, data: expect.objectContaining({ status: "FAILED" }),
    });
  });

  it("fails a direct download unreachable beyond the give-up window", async () => {
    queueStaleTasks([
      directRow({ updatedAt: new Date(Date.now() - 7 * 60 * 60_000) }),
    ]);
    ssh.execRemoteCommand.mockRejectedValueOnce(new Error("connect ETIMEDOUT"));

    const res = await reconcileStaleRunningDownloadTasks();

    expect(res.failed).toBe(1);
  });

  it("also applies the unreachable deadline when SSH preparation fails before the probe", async () => {
    queueStaleTasks([directRow({ updatedAt: new Date(Date.now() - 7 * 60 * 60_000) })]);
    ssh.buildSshParamsFromServer.mockRejectedValueOnce(new Error("address unavailable"));
    expect(await reconcileStaleRunningDownloadTasks()).toMatchObject({ failed: 1 });
    expect(ssh.execRemoteCommand).not.toHaveBeenCalled();
  });
});

describe("reconcileStaleRunningDownloadTasks — relay", () => {
  it("skips a relay task not yet stale past the download cap", async () => {
    queueStaleTasks([
      relayRow({ updatedAt: new Date(Date.now() - 30 * 60_000) }),
    ]);

    const res = await reconcileStaleRunningDownloadTasks();

    expect(res.completed + res.failed).toBe(0);
    expect(aria2.tellStatus).not.toHaveBeenCalled();
  });

  it("fails a long-stale relay task once aria2 reports complete (transfer unconfirmed)", async () => {
    queueStaleTasks([relayRow()]);
    aria2.tellStatus.mockResolvedValueOnce({ status: "complete" });

    const res = await reconcileStaleRunningDownloadTasks();

    expect(res.failed).toBe(1);
  });

  it("leaves a long-stale relay task still actively downloading in aria2", async () => {
    queueStaleTasks([relayRow()]);
    aria2.tellStatus.mockResolvedValueOnce({ status: "active" });

    const res = await reconcileStaleRunningDownloadTasks();

    expect(res.completed + res.failed).toBe(0);
    expect(prismaMock.downloadTask.updateMany).not.toHaveBeenCalled();
  });
});

describe("reconcileStaleRunningDownloadTasks — neither pid nor gid", () => {
  it("probes remote markers before failing a task whose database pid was never recorded", async () => {
    queueStaleTasks([
      directRow({ pid: null, aria2Gid: null, updatedAt: new Date(Date.now() - 7 * 60 * 60_000) }),
    ]);

    ssh.execRemoteCommand.mockResolvedValueOnce({ stdout: "UNKNOWN\n0", exitCode: 0 });
    const res = await reconcileStaleRunningDownloadTasks();

    expect(res.failed).toBe(1);
    expect(ssh.execRemoteCommand).toHaveBeenCalledTimes(1);
  });
});
