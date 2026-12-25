import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression coverage for the claim-before-side-effect ordering in the download
 * execute helpers. The durable download.execute job has maxAttempts=3 and the
 * worker re-dispatches a task it finds still RUNNING, so a retry / concurrent
 * tick MUST NOT (a) start a duplicate aria2 download or remote process, nor
 * (b) wipe the shared relay tempDir out from under the still-active first run.
 */

const prismaMock = {
  fileEntry: { findFirst: vi.fn(async () => null) },
  // The recycle-bin check reads the node a download lands on.
  storageNode: { findUnique: vi.fn(async () => ({ driver: "SFTP", basePath: "/data", server: { operatingSystem: "LINUX" } })) },
  downloadTask: {
    findUnique: vi.fn(),
    updateMany: vi.fn(),
    update: vi.fn(),
  },
  // The relay launch record locks the task row it updates.
  $queryRaw: vi.fn(),
  $transaction: vi.fn(async (body: (tx: unknown) => unknown) => body(prismaMock)),
};
vi.mock("@/lib/db", () => ({ prisma: prismaMock }));

const aria2 = {
  ensureAria2Daemon: vi.fn(async () => undefined),
  addUri: vi.fn(async (_urls: string[], options: Record<string, string>) => options.gid),
  removeDownload: vi.fn(async () => undefined),
  tellStatus: vi.fn(async () => ({ status: "complete", completedLength: "0", totalLength: "0", downloadSpeed: "0" })),
  publicAria2ErrorCode: vi.fn(() => "backend.aria2.startFailed"),
};
vi.mock("@/lib/downloads/redirect-chain", () => ({
  resolveDownloadRedirects: vi.fn(async (url: string) => ({ ok: true, url })),
  pinHttpSourceForAria2: vi.fn((url: string) => ({ uri: url, options: {} })),
}));
vi.mock("@/lib/aria2/service", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/aria2/service")>(),
  ...aria2,
}));

const ssh = {
  execRemoteCommand: vi.fn(async () => ({ stdout: "4321", exitCode: 0 })),
  buildSshParamsFromServer: vi.fn(async () => ({ host: "h", port: 22, username: "u" })),
  resolveRemoteRealPath: vi.fn(async ({remotePath}: {remotePath: string}) => remotePath),
  connectSsh: vi.fn(),
  createSshConfig: vi.fn(() => ({})),
};
vi.mock("@/lib/ssh/client", () => ssh);

const fsMock = {
  mkdir: vi.fn(async () => undefined),
  rm: vi.fn(async () => undefined),
  readdir: vi.fn(async () => [] as string[]),
  stat: vi.fn(async () => ({ size: 0 })),
  // 4 TB free: the relay only keeps clear of what the disk cannot hold.
  statfs: vi.fn(async () => ({ bavail: 1e9, bsize: 4096 })),
};
vi.mock("fs/promises", () => ({ default: fsMock, ...fsMock }));
vi.mock("fs", () => ({ default: { createReadStream: vi.fn() }, createReadStream: vi.fn() }));

vi.mock("@/lib/notification/service", () => ({ notifyDownloadResult: vi.fn(async () => undefined) }));
vi.mock("@/lib/downloads/remote-command", () => ({
  buildDirectDownloadCommand: vi.fn(() => "DL_CMD"),
  buildDirectDownloadStopCommand: vi.fn(() => "STOP_CMD"),
  parseDirectDownloadStopResult: (result: { stdout: string; exitCode?: number | null }) =>
    result.exitCode === 0 && /^(STOPPED|NOT_RUNNING)$/m.test(result.stdout) ? result.stdout.trim() : null,
  getDirectDownloadLogCommand: vi.fn(() => "LOG_CMD"),
  directLaunchProbeCommand: () => "PROBE_START",
  toRemoteChildPath: (base: string, f: string) => `${base}/${f}`,
}));
vi.mock("@/lib/shell-quote", () => ({ shellQuote: (s: string) => `'${s}'` }));
vi.mock("@/lib/downloads/helpers", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/downloads/helpers")>(),
  deriveDownloadFileNameFromUrl: (url: string) => new URL(url).pathname.split("/").filter(Boolean).pop() ?? null,
  indexDownloadedFileEntry: vi.fn(async () => undefined),
  buildProgressText: vi.fn(() => "progress"),
}));

const { executeAria2RelayDownload, executeDirectDownload } = await import("../execution");
const { Aria2GidNotFoundError } = await import("@/lib/aria2/service");
const { directEndpointIdentity } = await import("../direct-identity");
const { resolveDownloadRedirects } = await import("@/lib/downloads/redirect-chain");
const { buildDirectDownloadCommand } = await import("@/lib/downloads/remote-command");

const server = {
  id: "srv-1",
  origin: "PLATFORM",
  host: "h",
  port: 22,
  username: "u",
  operatingSystem: "LINUX",
  managementMode: "DIRECT",
  connectionType: "PASSWORD",
  sshKeyId: null,
  password: null,
  hostKeySha256: "ab",
  storageNode: { id: "node-1", basePath: "/data" },
  sshKey: { privateKey: "k" },
};

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.downloadTask.findUnique.mockResolvedValue({ teamId: "team-1" });
  prismaMock.downloadTask.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.downloadTask.update.mockResolvedValue({});
  prismaMock.$queryRaw.mockResolvedValue([{ status: "RUNNING", transferManifest: { phase: "reserved" } }]);
  fsMock.readdir.mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("executeAria2RelayDownload claim ordering", () => {
  it("does not start a duplicate download or wipe tempDir when the task is not resumable", async () => {
    // loadDownloadTeamId (1st findUnique) then the claim misses (count:0),
    // then the resume-lookup (2nd findUnique) reports a terminal task.
    prismaMock.downloadTask.findUnique
      .mockResolvedValueOnce({ teamId: "team-1" })
      .mockResolvedValueOnce({ status: "FAILED", aria2Gid: null });
    prismaMock.downloadTask.updateMany.mockResolvedValueOnce({ count: 0 });

    await executeAria2RelayDownload({ taskId: "task-1", server, urls: ["http://x/f"], targetPath: "/target" });

    expect(aria2.addUri).not.toHaveBeenCalled();
    expect(fsMock.rm).not.toHaveBeenCalled(); // tempDir never wiped
    expect(fsMock.mkdir).not.toHaveBeenCalled();
  });

  it("claims PENDING->RUNNING before calling addUri on a fresh dispatch", async () => {
    vi.useFakeTimers();
    prismaMock.downloadTask.findUnique
      .mockResolvedValueOnce({ teamId: "team-1" }) // loadDownloadTeamId
      .mockResolvedValue({ status: "RUNNING" }); // in-loop status checks
    aria2.tellStatus.mockResolvedValue({ status: "complete", completedLength: "0", totalLength: "0", downloadSpeed: "0" });
    fsMock.readdir.mockResolvedValue([]); // completed but no file -> terminal, exits fast

    const p = executeAria2RelayDownload({ taskId: "task-2", server, urls: ["http://x/f"], targetPath: "/target" });
    await vi.advanceTimersByTimeAsync(6000); // release the 5s poll sleep so the loop terminates
    await p;

    expect(aria2.addUri).toHaveBeenCalledTimes(1);
    const claimCall = prismaMock.downloadTask.updateMany.mock.calls[0]?.[0] as {
      where: { status: string };
      data: { status: string; aria2Gid: string };
    };
    expect(claimCall.where.status).toBe("PENDING");
    expect(claimCall.data.status).toBe("RUNNING");
    expect(claimCall.data.aria2Gid).toMatch(/^[a-f0-9]{16}$/);
    expect(aria2.addUri.mock.calls[0]?.[1].gid).toBe(claimCall.data.aria2Gid);
    // The claim (call 0) must precede addUri.
    const claimOrder = prismaMock.downloadTask.updateMany.mock.invocationCallOrder[0]!;
    const addUriOrder = aria2.addUri.mock.invocationCallOrder[0]!;
    expect(claimOrder).toBeLessThan(addUriOrder);
  });

  it("settles a missing legacy GID without blindly dispatching it again", async () => {
    vi.useFakeTimers();
    const gid = "0123456789abcdef";
    prismaMock.downloadTask.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.downloadTask.findUnique.mockResolvedValueOnce({ teamId: "team-1" })
      .mockResolvedValue({ status: "RUNNING", aria2Gid: gid, transferManifest: null });
    aria2.tellStatus.mockRejectedValueOnce(new Error("GID is not found"));
    const run = executeAria2RelayDownload({ taskId: "reserved", server, urls: ["https://fixture.invalid/file"], targetPath: "/target" });
    await vi.advanceTimersByTimeAsync(5000);
    await run;
    expect(aria2.addUri).not.toHaveBeenCalled();
    expect(aria2.tellStatus).toHaveBeenCalledWith(gid);
    expect(prismaMock.downloadTask.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "reserved", status: "RUNNING" }, data: expect.objectContaining({ status: "FAILED" }),
    }));
  });

  it("registers an unacknowledged reservation with its original GID", async () => {
    vi.useFakeTimers();
    const gid = "0123456789abcdef";
    prismaMock.downloadTask.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.downloadTask.findUnique.mockResolvedValueOnce({ teamId: "team-1" })
      .mockResolvedValue({ status: "RUNNING", aria2Gid: gid, transferManifest: { phase: "reserved" } });
    aria2.tellStatus.mockRejectedValueOnce(new Aria2GidNotFoundError("Missing transfer"));
    const run = executeAria2RelayDownload({ taskId: "reserved", server, urls: ["https://fixture.invalid/file"], targetPath: "/target" });
    await vi.advanceTimersByTimeAsync(5000);
    await run;
    expect(aria2.addUri).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ gid }));
  });

  it("keeps a reserved GID pending when a transport error quotes a missing transfer", async () => {
    const gid = "0123456789abcdef";
    prismaMock.downloadTask.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.downloadTask.findUnique.mockResolvedValueOnce({ teamId: "team-1" })
      .mockResolvedValue({ status: "RUNNING", aria2Gid: gid, transferManifest: { phase: "reserved" } });
    aria2.tellStatus.mockRejectedValueOnce(new Error(`GID ${gid} is not found`));

    await expect(executeAria2RelayDownload({ taskId: "reserved", server, urls: ["https://fixture.invalid/file"], targetPath: "/target" }))
      .rejects.toThrow("Aria2 launch acknowledgement unavailable");
    expect(aria2.addUri).not.toHaveBeenCalled();
    expect(prismaMock.downloadTask.updateMany).toHaveBeenCalledOnce();
  });

  it("leaves the transfer with its next owner if a polling RPC fails after lease loss", async () => {
    vi.useFakeTimers();
    const lease = new AbortController();
    prismaMock.downloadTask.findUnique.mockResolvedValueOnce({ teamId: "team-1" }).mockResolvedValue({ status: "RUNNING" });
    aria2.tellStatus.mockImplementationOnce(async () => { lease.abort(); throw new Error("status unavailable"); });
    const run = executeAria2RelayDownload({ taskId: "lease", server, urls: ["https://fixture.invalid/file"], targetPath: "/target", fileName: null, maxSpeedKb: null, signal: lease.signal });
    const settled = expect(run).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(5000);
    await settled;
    expect(prismaMock.downloadTask.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "FAILED" }) }));
    expect(aria2.removeDownload).not.toHaveBeenCalled();
    expect(fsMock.rm).not.toHaveBeenCalled();
  });
});

describe("executeDirectDownload claim ordering", () => {
  it.each(["ETIMEDOUT", "ECONNREFUSED", "EHOSTUNREACH"])("explains a target SSH failure (%s) without exposing connection details", async code => {
    const message = code === "ETIMEDOUT" ? "SSH handshake timed out" : "connect to internal.example";
    ssh.resolveRemoteRealPath.mockRejectedValueOnce(Object.assign(new Error(message), { code }));
    await executeDirectDownload({ taskId: "offline", server, url: "https://fixture.invalid/file", targetPath: "/data/target", fileName: "file", sourceResolution: { hostname: "fixture.invalid", address: "192.0.2.1", port: 443 } });
    const { data } = prismaMock.downloadTask.updateMany.mock.calls.at(-1)![0];
    expect(data.status).toBe("FAILED");
    expect(localizeStoredSentence(data.errorMessage, "zh")).toMatch(/目标服务器.*SSH.*端口.*防火墙/);
    if (code === "ETIMEDOUT") expect(localizeStoredSentence(data.errorMessage, "zh")).toContain("超时");
    expect(localizeStoredSentence(data.errorMessage, "zh")).not.toMatch(/internal\.example|服务器日志/);
    expect(ssh.execRemoteCommand).not.toHaveBeenCalled();
  });

  it("does not attribute a source timeout to the target SSH server", async () => {
    vi.mocked(resolveDownloadRedirects).mockRejectedValueOnce(Object.assign(new Error("private source"), { code: "ETIMEDOUT" }));
    await executeDirectDownload({ taskId: "source", server, url: "https://fixture.invalid/file", targetPath: "/data/target", fileName: "file", sourceResolution: { hostname: "fixture.invalid", address: "192.0.2.1", port: 443 } });
    const { data } = prismaMock.downloadTask.updateMany.mock.calls.at(-1)![0];
    expect(data.status).toBe("FAILED");
    expect(localizeStoredSentence(data.errorMessage, "zh")).not.toMatch(/private source|SSH/);
  });

  it.each(["", "1234"])("recovers a reserved direct launch from the original start receipt %j", async receipt => {
    const reserved = { directEndpoint: directEndpointIdentity(server), phase: "reserved", cleanupComplete: true };
    prismaMock.downloadTask.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.downloadTask.findUnique.mockResolvedValueOnce({ teamId: "team" }).mockResolvedValueOnce({ status: "RUNNING", transferManifest: reserved });
    ssh.execRemoteCommand.mockResolvedValueOnce({ stdout: receipt, exitCode: 0 }).mockResolvedValue({ stdout: "4321", exitCode: 0 });
    await executeDirectDownload({ taskId: "reserved", server, url: "https://fixture.invalid/file", targetPath: "/data/target", fileName: "file", sourceResolution: { hostname: "fixture.invalid", address: "192.0.2.1", port: 443 } });
    expect(ssh.execRemoteCommand).toHaveBeenCalledTimes(receipt ? 1 : 2);
    expect(prismaMock.downloadTask.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ pid: receipt ? 1234 : 4321, transferManifest: { ...reserved, ...(!receipt && { receiptVersion: 2 }), phase: "dispatched" } }),
    }));
  });

  it("keeps a reservation retryable when the original host cannot answer the start probe", async () => {
    const reserved = { directEndpoint: directEndpointIdentity(server), phase: "reserved", cleanupComplete: true };
    prismaMock.downloadTask.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.downloadTask.findUnique.mockResolvedValueOnce({ teamId: "team" }).mockResolvedValueOnce({ status: "RUNNING", transferManifest: reserved });
    ssh.execRemoteCommand.mockRejectedValueOnce(new Error("temporarily offline"));
    await expect(executeDirectDownload({ taskId: "reserved", server, url: "https://fixture.invalid/file", targetPath: "/data/target", fileName: "file", sourceResolution: { hostname: "fixture.invalid", address: "192.0.2.1", port: 443 } })).rejects.toThrow("temporarily offline");
    expect(prismaMock.downloadTask.updateMany).toHaveBeenCalledOnce();
  });
  it("does not spawn a remote process when the task is not PENDING", async () => {
    prismaMock.downloadTask.updateMany.mockResolvedValueOnce({ count: 0 }); // claim miss

    await executeDirectDownload({ taskId: "task-3", server, url: "http://x/f", targetPath: "/data/target", fileName: null, sourceResolution: {
      hostname: "x",
      address: "1.2.3.4",
      port: 443,
    } });

    expect(ssh.execRemoteCommand).not.toHaveBeenCalled(); // no mkdir, no spawn
  });

  it("rejects a target redirected outside the physical root before launching curl", async () => {
    ssh.resolveRemoteRealPath.mockResolvedValueOnce("/storage").mockResolvedValueOnce("/outside/file");
    await executeDirectDownload({ taskId: "task-link", server, url: "http://x/file", targetPath: "/data/target", fileName: "file", sourceResolution: { hostname: "x", address: "1.2.3.4", port: 80 } });
    expect(ssh.execRemoteCommand).not.toHaveBeenCalled();
    expect(prismaMock.downloadTask.updateMany).toHaveBeenLastCalledWith({
      where: { id: "task-link", status: "RUNNING" },
      data: { status: "FAILED", errorMessage: expect.any(String) },
    });
  });

  it("claims before spawning and records the pid on success", async () => {
    await executeDirectDownload({ taskId: "task-4", server, url: "http://x/f", targetPath: "/data/target", fileName: null, sourceResolution: {
      hostname: "x",
      address: "1.2.3.4",
      port: 443,
    } });

    const claimCall = prismaMock.downloadTask.updateMany.mock.calls[0]?.[0] as {
      where: { status: string };
      data: { status: string };
    };
    expect(claimCall.where.status).toBe("PENDING");
    // The claim must precede the first remote command (mkdir/spawn).
    const claimOrder = prismaMock.downloadTask.updateMany.mock.invocationCallOrder[0]!;
    const firstExecOrder = ssh.execRemoteCommand.mock.invocationCallOrder[0]!;
    expect(claimOrder).toBeLessThan(firstExecOrder);
    // pid recorded via a RUNNING-guarded update.
    const pidUpdate = prismaMock.downloadTask.updateMany.mock.calls.find(
      (c) => (c[0] as { data: { pid?: number } }).data.pid === 4321,
    );
    expect(pidUpdate).toBeTruthy();
  });

  it("retains the pid for reconciliation when cleanup cannot confirm the stop", async () => {
    ssh.execRemoteCommand
      .mockResolvedValueOnce({ stdout: "4321", exitCode: 0 })
      .mockResolvedValueOnce({ stdout: "", exitCode: 0 });
    prismaMock.downloadTask.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockRejectedValueOnce(new Error("pid persistence unavailable"));

    await executeDirectDownload({ taskId: "task-5", server, url: "http://x/f", targetPath: "/data/target", fileName: "f", sourceResolution: {
      hostname: "x",
      address: "1.2.3.4",
      port: 443,
    } });

    expect(ssh.execRemoteCommand).toHaveBeenCalledTimes(2);
    const cleanupCall = (ssh.execRemoteCommand.mock.calls as unknown[][])[1]?.[0];
    expect(cleanupCall).toEqual(expect.objectContaining({ command: "STOP_CMD" }));
    expect(prismaMock.downloadTask.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { id: "task-5", status: "RUNNING" },
      data: { pid: 4321, progress: expect.any(String) },
    }));
  });

  it("stops the remote download it just started when the task was cancelled during the spawn", async () => {
    ssh.execRemoteCommand
      .mockResolvedValueOnce({ stdout: "4321", exitCode: 0 }) // spawn
      .mockResolvedValueOnce({ stdout: "STOPPED\n", exitCode: 0 }); // stop
    prismaMock.downloadTask.updateMany
      .mockResolvedValueOnce({ count: 1 }) // PENDING -> RUNNING claim
      .mockResolvedValueOnce({ count: 0 }); // pid record: the row is CANCELLED now
    const { indexDownloadedFileEntry } = await import("@/lib/downloads/helpers");

    await executeDirectDownload({ taskId: "task-6", server, url: "http://x/f", targetPath: "/data/target", fileName: "f", sourceResolution: {
      hostname: "x",
      address: "1.2.3.4",
      port: 443,
    } });

    expect(ssh.execRemoteCommand).toHaveBeenCalledTimes(2);
    expect((ssh.execRemoteCommand.mock.calls as unknown[][])[1]?.[0]).toEqual(expect.objectContaining({ command: "STOP_CMD" }));
    expect(indexDownloadedFileEntry).not.toHaveBeenCalled();
    expect(prismaMock.downloadTask.updateMany).toHaveBeenCalledTimes(2);
  });
});

describe("relayExceedsLimits", () => {
  it("holds each file to the per-file limit and all of them to the quota left", async () => {
    const { relayExceedsLimits } = await import("@/lib/downloads/execution");
    const files = [{ size: 40 }, { size: 50 }];
    expect(relayExceedsLimits(files, { maxFileBytes: null, remainingBytes: null })).toBe(false);
    expect(relayExceedsLimits(files, { maxFileBytes: BigInt(50), remainingBytes: BigInt(90) })).toBe(false);
    expect(relayExceedsLimits(files, { maxFileBytes: BigInt(45), remainingBytes: null })).toBe(true);
    expect(relayExceedsLimits(files, { maxFileBytes: null, remainingBytes: BigInt(89) })).toBe(true);
  });
});

describe("relayCapacityProblem", () => {
  it("stops a torrent that exceeds the creator's limits, or the disk it is written to, before it is downloaded", async () => {
    const { relayCapacityProblem } = await import("@/lib/downloads/execution");
    const os = await import("node:os");
    const dir = os.tmpdir();
    expect(await relayCapacityProblem(10, 0, { maxFileBytes: null, remainingBytes: null }, dir)).toBeNull();
    const limits = { maxFileBytes: BigInt(50), remainingBytes: BigInt(90) };
    const files = [{ selected: "true", length: "45" }, { selected: "true", length: "45" }, { selected: "false", length: "120" }];
    expect(await relayCapacityProblem(90, 0, limits, dir, files)).toBeNull();
    expect(await relayCapacityProblem(90, 0, limits, dir)).toBeNull();
    expect(await relayCapacityProblem(91, 0, limits, dir, files)).toEqual(expect.any(String));
    expect(await relayCapacityProblem(60, 0, limits, dir, [{ selected: "true", length: "60" }])).toEqual(expect.any(String));
    // More than the disk has free (a petabyte): refused whatever the limits say.
    expect(await relayCapacityProblem(1e15, 0, undefined, dir)).toEqual(expect.any(String));
    // What has been downloaded already is on the disk, so only the rest counts.
    expect(await relayCapacityProblem(1e15, 1e15 - 1, undefined, dir)).toBeNull();
  });
});

describe("executeDirectDownload with a redirecting link", () => {
  const resolution = { hostname: "github.com", address: "140.82.112.3", port: 443 as const };

  it("hands curl the end of the checked redirect chain, named after the link the user gave", async () => {
    // curl runs with --max-redirs 0: a GitHub release asset (302 to a signed
    // CDN URL) failed with curl error 47 before the chain was resolved here.
    vi.mocked(resolveDownloadRedirects).mockResolvedValueOnce({
      ok: true,
      url: "https://release-assets.githubusercontent.com/github-production-release-asset/1/abc?sig=x",
      resolution: { hostname: "release-assets.githubusercontent.com", address: "185.199.108.133", port: 443 },
    });

    await executeDirectDownload({ taskId: "task-r1", server, url: "https://github.com/cli/cli/releases/download/v2.62.0/gh_2.62.0_checksums.txt", targetPath: "/data/target", fileName: null, sourceResolution: resolution });

    expect(buildDirectDownloadCommand).toHaveBeenCalledWith(expect.objectContaining({
      url: "https://release-assets.githubusercontent.com/github-production-release-asset/1/abc?sig=x",
      fileName: "gh_2.62.0_checksums.txt",
      sourceResolution: { hostname: "release-assets.githubusercontent.com", address: "185.199.108.133", port: 443 },
    }));
  });

  it("fails the task with the reason when a redirect target is refused, without a remote process", async () => {
    vi.mocked(resolveDownloadRedirects).mockResolvedValueOnce({ ok: false, reason: "Redirect target rejected: private address" });
    vi.mocked(buildDirectDownloadCommand).mockClear();

    await executeDirectDownload({ taskId: "task-r2", server, url: "https://example.com/file.zip", targetPath: "/data/target", fileName: null, sourceResolution: resolution });

    expect(buildDirectDownloadCommand).not.toHaveBeenCalled();
    expect(prismaMock.downloadTask.updateMany).toHaveBeenCalledWith({
      where: { id: "task-r2", status: "RUNNING" },
      data: { status: "FAILED", errorMessage: "Redirect target rejected: private address" },
    });
  });
});
