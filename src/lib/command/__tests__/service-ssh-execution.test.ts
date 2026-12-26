import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import {
  setupCommandService,
  type MockChildProcess,
  mockPrisma,
  spawnMock,
  sshCredentials,
} from "./service-fixture";
import { createCommandRequest } from "../service";

describe("command SSH credentials, host keys and execution limits", () => {
  setupCommandService();

  it("decrypts stored server password before password SSH execution", async () => {
    const { encryptServerPassword } = await import("@/lib/ssh/ssh-key-crypto");
    mockPrisma.commandRequest.create.mockResolvedValue({
      id: "req_pw_1",
      status: "APPROVED",
      targets: [{ id: "target_pw_1" }],
    });
    mockPrisma.commandTarget.findMany.mockResolvedValue([
      {
        id: "target_pw_1",
        server: {
          id: "srv_pw_1",
          name: "pw-prod-1",
          host: "203.0.113.20",
          port: 22,
          username: "admin",
          connectionType: "PASSWORD",
          password: encryptServerPassword("plain-secret"),
          sshKey: null,
          hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000",
        },
        commandRequest: { command: "uptime" },
      },
    ]);
    mockPrisma.commandRequest.update.mockResolvedValue({ id: "req_pw_1", status: "RUNNING" });
    mockPrisma.commandRequest.findUnique.mockResolvedValue({ id: "req_pw_1", targets: [{ id: "target_pw_1", status: "COMPLETED" }] });

    await createCommandRequest({
      title: "Run uptime",
      command: "uptime",
      requesterId: "u_1",
      submissionMode: "user",
      serverIds: ["srv_pw_1"],
    }, undefined, undefined, undefined, { origin: "USER_UI" });

    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledWith(
      "sshpass",
      // Pinned host key → StrictHostKeyChecking=yes with a real known-hosts file.
      expect.arrayContaining(["-e", "ssh", "-o", "StrictHostKeyChecking=yes", "-o", "LogLevel=ERROR"]),
      expect.objectContaining({
        env: expect.objectContaining({ SSHPASS: "plain-secret" }),
      }),
    ));
    // Destination must be terminated by `--` so a `-`-leading identifier cannot
    // be reinterpreted as a local ssh option (argv-injection guard).
    const pwArgs = spawnMock.mock.calls.at(-1)?.[1] as string[];
    expect(pwArgs).toContain("--");
    expect(pwArgs.indexOf("--")).toBeLessThan(pwArgs.indexOf("admin@203.0.113.20"));
    expect(pwArgs).not.toContain("UserKnownHostsFile=/dev/null");
  });

  it("routes pinned SSH execution through a verified known-hosts file with a -- destination guard", async () => {
    mockPrisma.commandRequest.create.mockResolvedValue({
      id: "req_known_hosts_1",
      status: "APPROVED",
      targets: [{ id: "target_known_hosts_1" }],
    });
    mockPrisma.commandTarget.findMany.mockResolvedValue([
      {
        id: "target_known_hosts_1",
        server: {
          id: "srv_known_hosts_1",
          name: "prod-node",
          host: "203.0.113.20",
          port: 22,
          username: "root",
          ...sshCredentials,
          hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000",
        },
        commandRequest: { command: "uptime" },
      },
    ]);
    mockPrisma.commandRequest.update.mockResolvedValue({ id: "req_known_hosts_1", status: "RUNNING" });
    mockPrisma.commandRequest.findUnique.mockResolvedValue({ id: "req_known_hosts_1", targets: [{ id: "target_known_hosts_1", status: "COMPLETED" }] });

    await createCommandRequest({
      title: "Run uptime",
      command: "uptime",
      requesterId: "u_1",
      submissionMode: "user",
      serverIds: ["srv_known_hosts_1"],
    }, undefined, undefined, undefined, { origin: "USER_UI" });

    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledWith(
      "ssh",
      // Pinned key → strict checking; never the unpinned /dev/null accept-new fallback.
      expect.arrayContaining(["-o", "StrictHostKeyChecking=yes", "-o", "LogLevel=ERROR"]),
      expect.any(Object),
    ));
    const args = spawnMock.mock.calls.at(-1)?.[1] as string[];
    expect(args).not.toContain("UserKnownHostsFile=/dev/null");
    // `--` precedes the destination so a hostile identifier can't become an ssh option.
    expect(args).toContain("--");
    expect(args.indexOf("--")).toBeLessThan(args.indexOf("root@203.0.113.20"));
    await vi.waitFor(() => expect(mockPrisma.commandTarget.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: "target_known_hosts_1" }) }),
    ));
  });

  it("fails closed (no SSH) when a DIRECT target has no pinned host key", async () => {
    mockPrisma.commandRequest.create.mockResolvedValue({
      id: "req_nopin_1",
      status: "APPROVED",
      targets: [{ id: "target_nopin_1" }],
    });
    mockPrisma.commandTarget.findMany.mockResolvedValue([
      {
        id: "target_nopin_1",
        server: {
          id: "srv_nopin_1",
          name: "unpinned-node",
          host: "203.0.113.30",
          port: 22,
          username: "root",
          ...sshCredentials,
          hostKeySha256: null,
        },
        commandRequest: { command: "uptime" },
      },
    ]);
    mockPrisma.commandRequest.update.mockResolvedValue({ id: "req_nopin_1", status: "RUNNING" });
    mockPrisma.commandRequest.findUnique.mockResolvedValue({ id: "req_nopin_1", targets: [{ id: "target_nopin_1", status: "FAILED" }] });

    await createCommandRequest({
      title: "Run uptime",
      command: "uptime",
      requesterId: "u_1",
      submissionMode: "user",
      serverIds: ["srv_nopin_1"],
    }, undefined, undefined, undefined, { origin: "USER_UI" });

    // No SSH subprocess is ever spawned, and the target is marked FAILED.
    await vi.waitFor(() => expect(mockPrisma.commandTarget.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "target_nopin_1" }),
        data: expect.objectContaining({ status: "FAILED" }),
      }),
    ));
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("kills long-running SSH commands and marks the target failed with timeout output", async () => {
    vi.useFakeTimers();
    // 5_000 is `runtime.commandExecutionTimeoutMs`'s declared min; a smaller
    // override is clamped up to it, so the advance below must match the min.
    process.env.COMMAND_EXECUTION_TIMEOUT_MS = "5000";
    mockPrisma.commandRequest.create.mockResolvedValue({
      id: "req_timeout_1",
      status: "APPROVED",
      targets: [{ id: "target_timeout" }],
    });
    mockPrisma.commandTarget.findMany.mockResolvedValue([
      {
        id: "target_timeout",
        server: {
          id: "srv_timeout",
          name: "slow-node",
          host: "203.0.113.13",
          port: 22,
          username: "root",
          ...sshCredentials,
          hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000",
        },
        commandRequest: { command: "sleep 3600" },
      },
    ]);
    let timeoutChild!: MockChildProcess;
    spawnMock.mockImplementationOnce(() => {
      timeoutChild = new EventEmitter() as MockChildProcess;
      timeoutChild.stdout = new EventEmitter();
      timeoutChild.stderr = new EventEmitter();
      timeoutChild.kill = vi.fn(() => {
        timeoutChild.emit("close", null);
        return true;
      });
      return timeoutChild;
    });
    mockPrisma.commandRequest.update.mockResolvedValue({ id: "req_timeout_1", status: "RUNNING" });
    mockPrisma.commandRequest.findUnique.mockResolvedValue({ id: "req_timeout_1", targets: [{ id: "target_timeout", status: "FAILED" }] });

    await createCommandRequest({
      title: "Slow command",
      command: "sleep 3600",
      requesterId: "u_1",
      submissionMode: "user",
      serverIds: ["srv_timeout"],
    }, undefined, undefined, undefined, { origin: "USER_UI" });

    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(5000);

    await vi.waitFor(() => expect(timeoutChild.kill).toHaveBeenCalledWith("SIGTERM"));
    await vi.waitFor(() =>
      expect(mockPrisma.commandTarget.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: "target_timeout" }),
        data: expect.objectContaining({
          status: "FAILED",
          exitCode: 124,
          stderr: expect.stringContaining("terminated"),
        }),
      }),
    );
    await vi.waitFor(() =>
      expect(mockPrisma.commandRequest.updateMany).toHaveBeenCalledWith({
        where: { id: "req_timeout_1", status: { in: ["RUNNING", "APPROVED"] } },
        data: { status: "FAILED", workerId: null, workerHeartbeatAt: null },
      }),
    );
  });

  it("truncates oversized SSH output before persisting target logs", async () => {
    // 4096 is `runtime.commandOutputLimitBytes`'s declared min; anything lower
    // is clamped up to it, so the emitted payload below has to exceed 4 KiB for
    // the truncation branch to run at all.
    process.env.COMMAND_OUTPUT_LIMIT_BYTES = "4096";
    mockPrisma.commandRequest.create.mockResolvedValue({
      id: "req_output_1",
      status: "APPROVED",
      targets: [{ id: "target_output" }],
    });
    mockPrisma.commandTarget.findMany.mockResolvedValue([
      {
        id: "target_output",
        server: {
          id: "srv_output",
          name: "chatty-node",
          host: "203.0.113.14",
          port: 22,
          username: "root",
          ...sshCredentials,
          hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000",
        },
        commandRequest: { command: "yes" },
      },
    ]);
    spawnMock.mockImplementationOnce(() => {
      const child = new EventEmitter() as MockChildProcess;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = vi.fn(() => true);
      queueMicrotask(() => {
        child.stdout.emit("data", Buffer.from("abcdefghij".repeat(500)));
        child.emit("close", 0);
      });
      return child;
    });
    mockPrisma.commandRequest.update.mockResolvedValue({ id: "req_output_1", status: "RUNNING" });
    mockPrisma.commandRequest.findUnique.mockResolvedValue({ id: "req_output_1", targets: [{ id: "target_output", status: "COMPLETED" }] });

    await createCommandRequest({
      title: "Chatty command",
      command: "yes",
      requesterId: "u_1",
      submissionMode: "user",
      serverIds: ["srv_output"],
    }, undefined, undefined, undefined, { origin: "USER_UI" });

    await vi.waitFor(() =>
      expect(mockPrisma.commandTarget.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: "target_output" }),
        data: expect.objectContaining({
          status: "COMPLETED",
          stdout: expect.stringContaining("output truncated"),
          exitCode: 0,
        }),
      }),
    );
  });
});
