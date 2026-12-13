/** @vitest-environment node */
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  serverFindUnique: vi.fn(),
  serverUpdate: vi.fn(),
  slot: { upsert: vi.fn(), findFirst: vi.fn(), deleteMany: vi.fn() },
  legacy: { findUnique: vi.fn(async () => null), deleteMany: vi.fn(async () => ({ count: 0 })) },
  jobFindFirst: vi.fn(async () => null),
  buildSshParamsFromServer: vi.fn(),
  execRemoteCommand: vi.fn(),
  dispatch: vi.fn(),
}));

vi.mock("@/lib/concurrency/advisory-lock", () => ({ acquireAdvisoryLock: async () => async () => {} }));
vi.mock("@/lib/db", () => {
  const client = {
    server: { findUnique: mocks.serverFindUnique, update: mocks.serverUpdate, updateMany: mocks.serverUpdate },
    agentInstallSlot: mocks.slot, setting: mocks.legacy, serverAgentJob: { findFirst: mocks.jobFindFirst },
    $queryRaw: async () => [{ id: "team1" }],
  };
  return { prisma: { ...client, $transaction: (work: (tx: typeof client) => unknown) => work(client) } };
});
vi.mock("@/lib/ssh/client", () => ({
  buildSshParamsFromServer: mocks.buildSshParamsFromServer,
  execRemoteCommand: mocks.execRemoteCommand,
}));
vi.mock("../monitor", () => ({ MONITOR_SCRIPT: "echo metrics" }));
vi.mock("@/lib/command/agent-dispatch", () => ({ executeCommandWithAgent: mocks.dispatch }));
vi.mock("@/lib/config/env", () => ({
  config: { auth: { secret: "test-only-proof-key" }, app: { baseUrl: "https://hub.example.com" } },
}));

import { authenticateServerAgent, awaitPreviousAgentIdle, installServerAgent, uninstallServerAgent } from "../agent-service";
import { AGENT_VERSION } from "../agent-version";
import { activatePendingAgent, tokenHash } from "../agent/identity";

const linuxServer = {
  id: "srv1",
  operatingSystem: "LINUX",
  connectionType: "PASSWORD",
  password: "secret",
  sshKeyId: null,
  sshKey: null,
  agentLastSeenAt: null,
  teamId: "team1",
  agentTokenHash: null,
  managementMode: "AGENT",
  enabled: true,
  host: "203.0.113.5",
  port: 22,
  username: "root",
  hostKeySha256: null,
};

describe("Linux Agent install over SSH", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.buildSshParamsFromServer.mockResolvedValue({ host: "203.0.113.5" });
    mocks.serverFindUnique.mockReset().mockResolvedValue(null);
    mocks.execRemoteCommand.mockReset().mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 });
    mocks.serverUpdate.mockResolvedValue({ id: "srv1" });
    mocks.slot.deleteMany.mockResolvedValue({ count: 1 });
    mocks.slot.findFirst.mockResolvedValue(null);
    mocks.slot.upsert.mockImplementation(async ({ create, update }) => {
      const row = { id: "slot1", purpose: create.purpose, payload: update.payload, expiresAt: update.expiresAt, updatedAt: new Date() };
      mocks.slot.findFirst.mockResolvedValue(row);
      return { id: row.id, updatedAt: row.updatedAt };
    });
  });

  it("runs as root or through passwordless sudo, checks its needs, and restarts a running Agent", async () => {
    mocks.serverFindUnique.mockResolvedValueOnce(linuxServer);
    mocks.execRemoteCommand.mockImplementationOnce(async ({ command, stdin }) => {
      // Token and agent.py travel over SSH stdin, never in shell command argv.
      expect(typeof stdin).toBe("string");
      const token = JSON.parse(String(stdin).match(/^TOKEN=(.+)$/m)![1]!);
      expect(String(command)).not.toContain(token);
      mocks.serverFindUnique.mockResolvedValueOnce(linuxServer).mockResolvedValueOnce(linuxServer);
      expect(await authenticateServerAgent(token)).toMatchObject({ id: "srv1", agentTokenHash: tokenHash(token) });
      // The candidate's first heartbeat switches the identity; authenticating it alone did not.
      expect(mocks.serverUpdate).not.toHaveBeenCalled();
      mocks.serverFindUnique.mockResolvedValueOnce(linuxServer);
      expect(await activatePendingAgent("srv1", tokenHash(token), AGENT_VERSION)).toBe(true);
      expect(mocks.slot.upsert.mock.lastCall![0].create).toMatchObject({ serverId: "srv1", purpose: "linux" });
      mocks.serverFindUnique.mockResolvedValueOnce({ id: "srv1" });
      return { exitCode: 0 };
    });

    await expect(installServerAgent("srv1")).resolves.toEqual({ installed: true });

    const command = mocks.execRemoteCommand.mock.calls[0]?.[0]?.command as string;
    // ubuntu, opc, ec2-user… cannot write /opt or /etc/systemd themselves.
    expect(command.startsWith(`if [ "$(id -u)" -eq 0 ]; then sh -c '`)).toBe(true);
    expect(command).toContain("sudo -n sh -c '");
    expect(command).toContain("The Agent needs python3");
    expect(command).toContain("The Agent needs systemd");
    expect(command).toContain('cat > "$candidate/agent.py"');
    // `enable --now` left an installed Agent running with its revoked token.
    expect(command).toContain("systemctl restart vcontrolhub-agent.service");
    expect(command).toContain("Restart=on-failure");
    expect(command).not.toContain("enable --now");
    expect(mocks.execRemoteCommand.mock.invocationCallOrder[0]!).toBeLessThan(mocks.serverUpdate.mock.invocationCallOrder[0]!);
    expect(mocks.serverUpdate.mock.calls[0]![0].data.agentTokenHash).toEqual(expect.any(String));
  });

  it("records why an install failed", async () => {
    mocks.serverFindUnique.mockResolvedValueOnce(linuxServer);
    mocks.execRemoteCommand.mockResolvedValueOnce({ stdout: "", stderr: "sudo: a password is required", exitCode: 1 });

    await expect(installServerAgent("srv1")).rejects.toThrow("sudo: a password is required");
    expect(mocks.serverUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.serverUpdate).toHaveBeenCalledWith({
      where: { id: "srv1", teamId: "team1", managementMode: "AGENT", agentTokenHash: null },
      data: { agentLastError: "sudo: a password is required" },
    });
  });

  it.skipIf(process.platform === "win32")("restores the script, identity and unit together after a failed service restart", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "vch-install-"));
    try {
      const agentDir = path.join(dir, "installation"), unit = path.join(dir, "unit");
      await mkdir(agentDir);
      await writeFile(path.join(agentDir, "agent.py"), "original agent");
      await writeFile(path.join(agentDir, "install-id"), "original identity");
      await writeFile(unit, "original unit");
      for (const [name, script] of Object.entries({
        systemctl: '#!/bin/sh\necho "$*" >> "$TEST_STATE"\n[ "$1" != restart ]',
        "systemd-run": "#!/bin/sh\nexit 0", id: "#!/bin/sh\necho 0",
      })) {
        await writeFile(path.join(dir, name), script);
        await chmod(path.join(dir, name), 0o755);
      }
      mocks.serverFindUnique.mockResolvedValueOnce(linuxServer);
      mocks.execRemoteCommand.mockImplementation(async ({ command, stdin }) => {
        const isolated = command.replaceAll("/opt/vcontrolhub-agent", agentDir)
          .replaceAll("/etc/systemd/system/vcontrolhub-agent.service", unit)
          .replaceAll("/run/vcontrolhub-agent-lifecycle.lock", path.join(dir, "lock"));
        try {
          const child = execFile("sh", ["-c", isolated], { env: { ...process.env, PATH: dir + ":" + process.env.PATH, TEST_STATE: path.join(dir, "state") } });
          if (stdin !== undefined) child.stdin?.end(stdin);
          await new Promise<void>((resolve, reject) => {
            child.once("error", reject);
            child.once("close", (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
          });
          return { exitCode: 0 };
        } catch { return { exitCode: 1, stderr: "restart failed" }; }
      });
      await expect(installServerAgent("srv1")).rejects.toThrow("restart failed");
      expect(await readFile(path.join(agentDir, "install-id"), "utf8")).toBe("original identity");
      expect(await readFile(path.join(agentDir, "agent.py"), "utf8")).toBe("original agent");
      expect(await readFile(unit, "utf8")).toBe("original unit");
      expect(await readFile(path.join(dir, "state"), "utf8")).toContain("start vcontrolhub-agent.service");
      expect(mocks.slot.deleteMany).toHaveBeenCalledWith({ where: { id: "slot1", updatedAt: expect.any(Date) } });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("keeps the existing token and drive pairings when the reinstall fails", async () => {
    mocks.serverFindUnique.mockResolvedValueOnce({ ...linuxServer, agentTokenHash: "hash-of-the-running-agent" });
    mocks.execRemoteCommand.mockResolvedValueOnce({ stdout: "", stderr: "python3: not found", exitCode: 127 });

    await expect(installServerAgent("srv1")).rejects.toThrow("python3: not found");
    expect(mocks.serverUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.serverUpdate).toHaveBeenCalledWith({
      where: { id: "srv1", teamId: "team1", managementMode: "AGENT", agentTokenHash: "hash-of-the-running-agent" },
      data: { agentLastError: "python3: not found" },
    });
  });

  it("keeps the existing token and drive pairings when the server cannot be reached at all", async () => {
    mocks.serverFindUnique.mockResolvedValueOnce({ ...linuxServer, agentTokenHash: "hash-of-the-running-agent" });
    mocks.execRemoteCommand.mockRejectedValueOnce(new Error("connect ETIMEDOUT 203.0.113.5:22"));

    await expect(installServerAgent("srv1")).rejects.toThrow("connect ETIMEDOUT");
    expect(mocks.serverUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.serverUpdate).toHaveBeenCalledWith({
      where: { id: "srv1", teamId: "team1", managementMode: "AGENT", agentTokenHash: "hash-of-the-running-agent" },
      data: { agentLastError: "connect ETIMEDOUT 203.0.113.5:22" },
    });
  });

  it("refuses to put the script Agent in place of a native vch-agent", async () => {
    // The reinstall action runs this installer, which writes the older Python generation.
    mocks.serverFindUnique.mockResolvedValueOnce({ ...linuxServer, agentTokenHash: "hash-of-the-running-agent", agentVersion: "vch-agent/2.1.0" });

    await expect(installServerAgent("srv1")).rejects.toMatchObject({ name: "BusinessError" });
    expect(mocks.slot.upsert).not.toHaveBeenCalled();
    expect(mocks.execRemoteCommand).not.toHaveBeenCalled();
    expect(mocks.serverUpdate).not.toHaveBeenCalled();
  });

  it("refuses a node without an SSH credential before its token is replaced", async () => {
    // The install script travels over SSH. Without a credential it was handed to the running Agent, whose token had
    // just been revoked: the Agent could not fetch the job and stayed locked out.
    mocks.serverFindUnique.mockResolvedValueOnce({ ...linuxServer, password: null, managementMode: "AGENT", agentTokenHash: "hash-of-the-running-agent" });

    await expect(installServerAgent("srv1")).rejects.toThrow(/SSH/);
    expect(mocks.serverUpdate).not.toHaveBeenCalled();
    expect(mocks.execRemoteCommand).not.toHaveBeenCalled();
  });
});

describe("waiting for the running Agent's receipts before a credential change", () => {
  const polling = { agentLastSeenAt: new Date(), managementMode: "AGENT", agentTokenHash: "current-credential" };
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.jobFindFirst.mockReset().mockResolvedValue(null);
    mocks.serverFindUnique.mockReset().mockResolvedValue({ ...polling, agentLastSeenAt: new Date() });
  });

  it("returns once the polling Agent has reported its claimed job", async () => {
    mocks.jobFindFirst.mockResolvedValueOnce({ id: "job1" } as never);
    await expect(awaitPreviousAgentIdle("srv1")).resolves.toBeUndefined();
    expect(mocks.jobFindFirst).toHaveBeenCalledTimes(2);
  });

  it("refuses once the budget is spent while the Agent still runs the job", async () => {
    mocks.jobFindFirst.mockResolvedValue({ id: "job1" } as never);
    await expect(awaitPreviousAgentIdle("srv1", Date.now())).rejects.toMatchObject({ status: 409 });
  });

  it("waits only for work claimed with the credential the server holds now", async () => {
    // Work claimed under an earlier credential can never be reported: it must not hold every later handover.
    await expect(awaitPreviousAgentIdle("srv1", Date.now())).resolves.toBeUndefined();
    expect(mocks.jobFindFirst).toHaveBeenCalledWith({
      where: {
        serverId: "srv1", completedAt: null, outcomeResolvedAt: null, status: { in: ["CLAIMED", "CANCELLED"] },
        OR: [{ claimTokenHash: "current-credential" }, { claimTokenHash: null, outcomeResolvedAt: null }],
      },
      select: { id: true },
    });
    // Without an Agent credential nothing can report any job.
    mocks.jobFindFirst.mockClear().mockResolvedValue({ id: "job1" } as never);
    mocks.serverFindUnique.mockResolvedValue({ ...polling, managementMode: "DIRECT" });
    await expect(awaitPreviousAgentIdle("srv1", Date.now())).resolves.toBeUndefined();
    expect(mocks.jobFindFirst).not.toHaveBeenCalled();
  });

  it("does not wait for an Agent that has gone silent", async () => {
    mocks.jobFindFirst.mockResolvedValue({ id: "job1" } as never);
    mocks.serverFindUnique.mockResolvedValue({ ...polling, agentLastSeenAt: new Date(Date.now() - 10 * 60_000) });
    await expect(awaitPreviousAgentIdle("srv1", Date.now())).resolves.toBeUndefined();
  });
});

describe("Agent removal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.buildSshParamsFromServer.mockResolvedValue({ host: "203.0.113.5" });
    mocks.serverUpdate.mockResolvedValue({ id: "srv1" });
  });

  it("reports what the removal actually did, and always revokes the token", async () => {
    mocks.serverFindUnique.mockResolvedValueOnce(linuxServer);
    mocks.execRemoteCommand.mockResolvedValueOnce({ stdout: "", stderr: "sudo: a password is required", exitCode: 1 });
    await expect(uninstallServerAgent("srv1")).resolves.toEqual({ removed: false, cleanupSkipped: true });
    const command = mocks.execRemoteCommand.mock.calls[0]?.[0]?.command as string;
    expect(command).toContain("sudo -n sh -c '");
    expect(command).toContain("vch-agent-recover.service vch-agent-update.service vch-agent.service vcontrolhub-agent.service");
    expect(command).toContain("systemctl daemon-reload");
    // Synchronous: no detached nohup, so the exit code means something.
    expect(command).not.toContain("nohup");
    expect(mocks.serverUpdate).toHaveBeenCalledWith({ where: { id: "srv1", managementMode: "AGENT" }, data: { agentTokenHash: null } });

    mocks.serverFindUnique.mockResolvedValueOnce({ ...linuxServer, agentVersion: "vch-agent/2", agentTokenHash: "running" });
    mocks.execRemoteCommand.mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 0 });
    await expect(uninstallServerAgent("srv1")).resolves.toMatchObject({ removed: false, cleanupSkipped: true });
    // A native Agent is identified without a script interpreter on the host.
    expect(mocks.execRemoteCommand.mock.calls[1]![0].command).toContain("sha256sum");
    expect(mocks.execRemoteCommand.mock.calls[1]![0].command).not.toContain("python3");
    mocks.serverFindUnique.mockResolvedValueOnce(linuxServer);
    mocks.execRemoteCommand.mockResolvedValueOnce({ stdout: "VCH_AGENT_REMOVED\n", stderr: "", exitCode: 0 });
    await expect(uninstallServerAgent("srv1")).resolves.toEqual({ removed: true });
  });

  it.each(["LINUX", "WINDOWS"])("reports an acknowledged %s self-removal as unverified", async operatingSystem => {
    mocks.serverFindUnique.mockResolvedValueOnce({
      ...linuxServer, password: null, operatingSystem, agentVersion: "vch-agent/2", agentTokenHash: "a".repeat(64), agentLastSeenAt: new Date(),
    });
    mocks.dispatch.mockResolvedValueOnce({ exitCode: 0 });
    await expect(uninstallServerAgent("srv1")).resolves.toEqual({ removed: false, cleanupSkipped: true, requested: true });
    expect(mocks.dispatch.mock.calls[0]![0].command).toContain(operatingSystem === "WINDOWS" ? "Register-ScheduledTask" : "systemd-run");
    expect(mocks.execRemoteCommand).not.toHaveBeenCalled();
  });
});
