/** @vitest-environment node */
import type { EventEmitter as EventEmitterType } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ handshake: "ready", connectCount: 0, endCount: 0, sftpOpenCount: 0, sftpEndCount: 0, read: vi.fn(), lastConfig: null as Record<string, unknown> | null,
  /** Commands that run until the test ends them, when holdCommands is set. */
  holdCommands: false, running: [] as Array<{ command: string; end: () => void }> }));

vi.mock("ssh2", async () => {
  const { EventEmitter } = await import("node:events");
  class FakeClient extends EventEmitter {
    connect(config: Record<string, unknown>) {
      state.connectCount += 1;
      state.lastConfig = config;
      queueMicrotask(() => {
        this.emit("header", { identRaw: "SSH-2.0-test" });
        if (state.handshake === "ready" || state.handshake === "ready-eof") this.emit("ready");
        if (state.handshake === "eof" || state.handshake === "ready-eof") {
          this.emit("end");
          this.emit("close");
        }
      });
      return this;
    }
    exec(command: string, callback: (error: Error | undefined, stream: EventEmitterType & { stderr: EventEmitterType }) => void) {
      const stream = new EventEmitter() as EventEmitterType & { stderr: EventEmitterType };
      stream.stderr = new EventEmitter();
      callback(undefined, stream);
      const end = () => {
        stream.emit("data", Buffer.from("ok"));
        stream.emit("close", 0);
      };
      if (state.holdCommands) state.running.push({ command, end });
      else queueMicrotask(end);
    }
    sftp(callback: (error: Error | undefined, sftp: {
      opendir: (path: string, done: (error: undefined, handle: Buffer) => void) => void;
      readdir: (path: string, done: (error: Error | undefined, entries: unknown[]) => void) => void;
      createReadStream: typeof state.read;
      end: () => void;
    }) => void) {
      state.sftpOpenCount += 1;
      callback(undefined, {
        opendir: (_path, done) => done(undefined, Buffer.from("handle")),
        createReadStream: state.read,
        readdir: (_path, done) => done(Object.assign(new Error("EOF"), { code: 1 }), []),
        end: () => { state.sftpEndCount += 1; },
      });
    }
    destroy() { this.end(); }
    end() {
      state.endCount += 1;
      this.emit("close");
    }
  }
  return { Client: FakeClient };
});

const { agent, findServer, acquireLock, releaseLock } = vi.hoisted(() => ({
  agent: vi.fn(), findServer: vi.fn(), acquireLock: vi.fn(), releaseLock: vi.fn(),
}));
vi.mock("@/lib/concurrency/advisory-lock", () => ({ acquireAdvisoryLock: acquireLock }));
vi.mock("@/lib/db", () => ({ prisma: { server: { findUnique: findServer } } }));
vi.mock("@/lib/ssh/agent-transport", () => ({ executeAgentCommand: agent }));

import { buildSshParamsFromServer, closeSshPool, connectSsh, execRemoteCommand, listRemoteDirectory, readRemoteFile } from "../client";
import { SshChannelsBusyError } from "../refusals";
import { encryptServerPassword } from "../ssh-key-crypto";

describe("SSH connection pool", () => {
  afterEach(async () => {
    await closeSshPool();
    state.handshake = "ready";
    vi.useRealTimers();
    state.connectCount = 0;
    state.endCount = 0;
    state.sftpOpenCount = 0;
    state.sftpEndCount = 0;
    state.holdCommands = false;
    state.running = [];
  });

  const command = { host: "fixture", port: 22, username: "ops", command: "uptime" };

  it("rejects a client that ends synchronously after ready and dials fresh for the next caller", async () => {
    state.handshake = "ready-eof";
    const waiters = await Promise.allSettled([execRemoteCommand(command), execRemoteCommand(command)]);
    expect(waiters.map(result => result.status)).toEqual(["rejected", "rejected"]);
    expect(state.connectCount).toBe(1);
    state.handshake = "ready";
    await expect(execRemoteCommand(command)).resolves.toMatchObject({ stdout: "ok" });
    expect(state.connectCount).toBe(2);
  });

  it("rejects all waiters on EOF after identification and replaces the failed dial after backoff", async () => {
    vi.useFakeTimers();
    state.handshake = "eof";
    const results = await Promise.allSettled([execRemoteCommand(command), execRemoteCommand(command)]);
    for (const result of results) {
      expect(result).toMatchObject({ status: "rejected", reason: expect.objectContaining({ message: expect.stringContaining("handshake") }) });
    }
    expect(state.connectCount).toBe(1);
    expect(state.endCount).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    state.handshake = "ready";
    await vi.advanceTimersByTimeAsync(31_000);
    await expect(execRemoteCommand(command)).resolves.toMatchObject({ stdout: "ok" });
    expect(state.connectCount).toBe(2);
  });

  it("bounds silent handshakes and cancels pending dials on shutdown", async () => {
    vi.useFakeTimers();
    state.handshake = "silent";
    const expired = expect(execRemoteCommand(command)).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(15_000);
    await expired;
    const cancelled = expect(execRemoteCommand({ ...command, host: "other" })).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(0);
    await closeSshPool();
    await cancelled;
    expect(state.endCount).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses the selected Agent for operations and only falls back before dispatch", async () => {
    const target = { host: "203.0.113.10", port: 22, username: "ops", password: "test", hostKeySha256: "SHA256:test",
      agentServerId: "test-node", preferAgent: true, command: "uptime" };
    agent.mockResolvedValueOnce({ stdout: "", stderr: "operation failed", exitCode: 9 });
    expect((await execRemoteCommand(target)).exitCode).toBe(9);
    agent.mockRejectedValueOnce(new Error("acknowledgement lost"));
    await expect(execRemoteCommand(target)).rejects.toThrow("acknowledgement lost");
    agent.mockResolvedValueOnce(null);
    await expect(execRemoteCommand({ ...target, hostKeySha256: null })).rejects.toThrow();
    expect(state.connectCount).toBe(0);
    agent.mockResolvedValueOnce(null);
    findServer.mockResolvedValueOnce(null);
    await expect(execRemoteCommand(target)).rejects.toThrow();
    expect(state.connectCount).toBe(0);
    agent.mockResolvedValueOnce(null);
    findServer.mockResolvedValueOnce({ ...target, password: encryptServerPassword("test"), id: "test-node", operatingSystem: "LINUX", managementMode: "AGENT", connectionType: "PASSWORD" });
    await execRemoteCommand(target);
    expect(state.connectCount).toBe(1);
  });

  it("checks the authorized customer and Agent token when a claimed identity falls back to SSH", async () => {
    const server = { id: "srv", teamId: "old", agentTokenHash: "token", host: "vps", port: 22,
      username: "ops", password: encryptServerPassword("test"), hostKeySha256: "pin", operatingSystem: "LINUX",
      managementMode: "AGENT", connectionType: "PASSWORD", sshKeyId: null };
    const target = await buildSshParamsFromServer(server, null, "old");
    acquireLock.mockResolvedValueOnce(releaseLock);
    agent.mockResolvedValueOnce(null);
    findServer.mockResolvedValueOnce(null);
    await expect(execRemoteCommand({ ...target, preferAgent: true, command: "uptime" })).rejects.toThrow();
    expect(agent).toHaveBeenCalledWith(expect.objectContaining({ expectedIdentity: expect.objectContaining({ teamId: "old", tokenHash: "token" }) }));
    expect(findServer).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      id: "srv", teamId: "old", agentTokenHash: "token", host: "vps", hostKeySha256: "pin",
    }) }));
    expect(state.connectCount).toBe(0);
  });

  it("checks the owner after a concurrent transfer releases its lock and holds that lock through dispatch", async () => {
    const target = { host: "host", port: 22, username: "ops", password: "pw", hostKeySha256: "pin",
      expectedIdentity: { serverId: "srv", teamId: "old", tokenHash: null }, command: "uptime" };
    const lock = Promise.withResolvers<typeof releaseLock>();
    acquireLock.mockReturnValueOnce(lock.promise);
    const pending = execRemoteCommand(target);
    await vi.waitFor(() => expect(acquireLock).toHaveBeenCalledWith("server-delete", "srv", { shared: true }));
    expect(state.connectCount).toBe(0);
    findServer.mockResolvedValueOnce(null);
    lock.resolve(releaseLock);
    await expect(pending).rejects.toThrow();
    expect(state.connectCount).toBe(0);
    expect(releaseLock).toHaveBeenCalled();

    let released = false;
    acquireLock.mockResolvedValueOnce(() => { released = true; });
    findServer.mockImplementation(async () => {
      expect(released).toBe(false);
      return { id: "srv" };
    });
    await expect(execRemoteCommand(target)).resolves.toMatchObject({ exitCode: 0 });
    expect(released).toBe(true);
  });

  it("rejects persisted SSH credentials without a pin before dialing", async () => {
    const params = await buildSshParamsFromServer({ id: "srv", teamId: "a", operatingSystem: "LINUX", managementMode: "DIRECT",
      connectionType: "PASSWORD", sshKeyId: null, password: encryptServerPassword("secret"), host: "vps", port: 22, username: "ops", hostKeySha256: null });
    await expect(execRemoteCommand({ ...params, command: "uptime" })).rejects.toThrow();
    await expect(listRemoteDirectory({ ...params, remotePath: "/" })).rejects.toThrow();
    expect(state.connectCount).toBe(0);
  });

  it("checks the host key of a direct dial whose parameters name no pin, as the platform's policy asks", async () => {
    vi.spyOn(await import("@/lib/settings/cached-flags"), "getSshEnforceHostKeyPin").mockReturnValue(true);
    const client = await connectSsh({ host: "203.0.113.10", port: 22, username: "root", password: "secret" });
    client.end();
    const verify = state.lastConfig?.hostVerifier as ((hash: string) => boolean) | undefined;
    expect(verify?.("an-unpinned-host-key")).toBe(false);
  });

  it("keeps pooled connections alive, so one dropped silently is closed and replaced (C-2)", async () => {
    // A pooled connection idles up to ten minutes. Without keepalives one that
    // a NAT or firewall dropped silently was found dead only by the next
    // request, which stalled until TCP gave up (often 15 minutes or more).
    await execRemoteCommand({ host: "203.0.113.10", port: 22, username: "root", password: "secret", command: "uptime" });
    expect(state.lastConfig).toMatchObject({ keepaliveInterval: 15_000, keepaliveCountMax: 4 });
  });

  it("reuses a ready SSH connection for commands with identical credentials", async () => {
    const connection = { host: "203.0.113.10", port: 22, username: "root", password: "secret" };
    await expect(execRemoteCommand({ ...connection, command: "first" })).resolves.toMatchObject({ stdout: "ok", exitCode: 0 });
    await expect(execRemoteCommand({ ...connection, command: "second" })).resolves.toMatchObject({ stdout: "ok", exitCode: 0 });
    expect(state.connectCount).toBe(1);
    expect(state.endCount).toBe(0);
  });

  it("runs at most eight commands on one connection and starts the others in the order they came", async () => {
    state.holdCommands = true;
    const connection = { host: "203.0.113.10", port: 22, username: "root", password: "secret" };
    const commands = Array.from({ length: 10 }, (_, index) => execRemoteCommand({ ...connection, command: `job-${index}` }));
    await vi.waitFor(() => expect(state.running).toHaveLength(8));
    expect(state.running.map(({ command }) => command)).toEqual(["job-0", "job-1", "job-2", "job-3", "job-4", "job-5", "job-6", "job-7"]);
    state.running[3]!.end();
    await vi.waitFor(() => expect(state.running).toHaveLength(9));
    state.running[0]!.end();
    await vi.waitFor(() => expect(state.running).toHaveLength(10));
    expect(state.running.slice(8).map(({ command }) => command)).toEqual(["job-8", "job-9"]);
    for (const { end } of state.running) end();
    await expect(Promise.all(commands)).resolves.toHaveLength(10);
    expect(state.connectCount).toBe(1);
  });

  it("lets a waiting command leave at its own deadline or abort, and hands the channel to the next in line", async () => {
    state.holdCommands = true;
    const connection = { host: "203.0.113.10", port: 22, username: "root", password: "secret" };
    const holders = Array.from({ length: 8 }, (_, index) => execRemoteCommand({ ...connection, command: `long-${index}` }));
    await vi.waitFor(() => expect(state.running).toHaveLength(8));
    const abort = new AbortController();
    const cancelled = execRemoteCommand({ ...connection, command: "cancelled", signal: abort.signal });
    const late = execRemoteCommand({ ...connection, command: "late", timeout: 50 });
    const next = execRemoteCommand({ ...connection, command: "next" });
    await expect(late).rejects.toBeInstanceOf(SshChannelsBusyError);
    abort.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    state.running[0]!.end();
    await vi.waitFor(() => expect(state.running).toHaveLength(9));
    expect(state.running[8]!.command).toBe("next");
    for (const { end } of state.running) end();
    await expect(Promise.all([...holders, next])).resolves.toHaveLength(9);
  });

  it("closes every SFTP channel while retaining the pooled SSH connection", async () => {
    const connection = { host: "203.0.113.10", port: 22, username: "root", password: "secret" };
    for (let index = 0; index < 12; index += 1) {
      await expect(listRemoteDirectory({ ...connection, remotePath: "/root" })).resolves.toEqual([]);
    }
    expect(state.connectCount).toBe(1);
    expect(state.sftpOpenCount).toBe(12);
    expect(state.sftpEndCount).toBe(12);
    expect(state.endCount).toBe(0);
  });

  it("lets a progressing file read outlive the metadata deadline and a full idle window", async () => {
    vi.useFakeTimers();
    try {
      const input = new PassThrough();
      state.read.mockReturnValueOnce(input);
      const result = readRemoteFile({ host: "fixture", port: 22, username: "ops", password: "test", remotePath: "/data/file" });
      await vi.advanceTimersByTimeAsync(60_000);
      input.write("first ");
      await vi.advanceTimersByTimeAsync(90_000);
      input.end("last");
      expect((await result).toString()).toBe("first last");
      expect(state.sftpEndCount).toBe(1);
    } finally { vi.useRealTimers(); }
  });
});
