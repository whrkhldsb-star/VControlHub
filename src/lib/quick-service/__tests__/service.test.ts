import { describe, expect, it, vi, beforeEach } from "vitest";

const { prismaMock, execFileSyncMock, execFileMock, spawnSyncMock, mkdirSyncMock, removeMock, writeAuditLogMock, busyPorts, loadOwnerMock, remoteCommandMock, remoteLoader } = vi.hoisted(() => ({
  prismaMock: {
    $transaction: vi.fn(),
    $executeRaw: vi.fn(),
    quickService: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(async () => ({ count: 1 })),
      delete: vi.fn(),
    },
    server: { findFirst: vi.fn() },
    auditLog: {
      findMany: vi.fn(),
    },
  },
  execFileSyncMock: vi.fn(),
  execFileMock: vi.fn(),
  spawnSyncMock: vi.fn(),
  mkdirSyncMock: vi.fn(),
  removeMock: vi.fn(),
  writeAuditLogMock: vi.fn(),
  loadOwnerMock: vi.fn(),
  remoteCommandMock: vi.fn(),
  remoteLoader: vi.fn(),
  // Ports the in-process net.createServer probe reports as busy (EADDRINUSE).
  busyPorts: new Set<number>(),
}));

vi.mock("@/lib/auth/owner-session", () => ({ loadApiTokenOwnerSession: loadOwnerMock, loadJobOwnerSession: loadOwnerMock }));
vi.mock("@/lib/ssh/server-target", () => ({ loadEnabledServerForSsh: remoteLoader }));
vi.mock("@/lib/ssh/client", () => ({ execRemoteCommand: remoteCommandMock }));
vi.mock("@/lib/db", () => ({ prisma: prismaMock }));
vi.mock("@/lib/auth/audit-log", () => ({ writeAuditLog: writeAuditLogMock }));
// Host data directories this process sees (device/inode as statDockerHostPaths reports them for
// the daemon). Removing takes a path out of it, so the post-deletion check sees the directory gone.
const { hostDirs, lstatSyncMock } = vi.hoisted(() => {
  const hostDirs = new Map<string, { dev: bigint; ino: bigint }>();
  const lstatSyncMock = vi.fn((path: string) => {
    const entry = hostDirs.get(path);
    if (!entry) throw Object.assign(new Error(`ENOENT: no such file or directory, lstat '${path}'`), { code: "ENOENT" });
    return { ...entry, isSymbolicLink: () => false, isDirectory: () => true };
  });
  return { hostDirs, lstatSyncMock };
});
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    default: { ...actual, mkdirSync: mkdirSyncMock, lstatSync: lstatSyncMock },
    mkdirSync: mkdirSyncMock, lstatSync: lstatSyncMock,
  };
});
vi.mock("child_process", () => ({
  default: { execFileSync: execFileSyncMock, execFile: execFileMock, spawnSync: spawnSyncMock },
  execFileSync: execFileSyncMock,
  execFile: execFileMock,
  spawnSync: spawnSyncMock,
}));
// Port availability is probed in-process (net.createServer) — no `node -e`
// child spawn anymore. The mock resolves listening vs EADDRINUSE from the
// shared busyPorts fixture set.
vi.mock("node:net", () => {
  const createServer = () => {
    const handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
    const server = {
      once(event: string, cb: (...args: unknown[]) => void) {
        (handlers[event] ??= []).push(cb);
        return server;
      },
      listen(port: number, _host: string, onListening?: () => void) {
        queueMicrotask(() => {
          if (busyPorts.has(port)) {
            for (const cb of handlers.error ?? []) cb(new Error("EADDRINUSE"));
            return;
          }
          onListening?.();
        });
        return server;
      },
      close(onClosed?: () => void) {
        queueMicrotask(() => onClosed?.());
        return server;
      },
    };
    return server;
  };
  return { default: { createServer }, createServer };
});

const { ownership, mounts, openProc, daemonStat } = vi.hoisted(() => ({ ownership: vi.fn(), mounts: vi.fn(), openProc: vi.fn(), daemonStat: vi.fn() }));
vi.mock("../mount-check", () => ({ verifyDockerMounts: mounts, statDockerHostPaths: daemonStat }));
vi.mock("../container-ownership", async (original) => ({
  ...await original<typeof import("../container-ownership")>(),
  ownedContainer: ownership,
}));
vi.mock("node:fs/promises", async (original) => ({
  ...await original<typeof import("node:fs/promises")>(), open: openProc, rm: removeMock,
}));
const oldId = "a".repeat(64);
const newId = "b".repeat(64);
const hubIdentity = { instanceKey: "hub-host", serverId: null };

import { checkPort, listQuickServices, installService, resetQuickServiceProcessStateForTests, startService, stopService, syncServiceStatus, uninstallService, updateService } from "../service";
import { containerHealthGate, getDockerEnvironmentStatus } from "../docker-cli";
import { ForbiddenError } from "@/lib/errors";
import { hubHostDockerSocketMount } from "@/lib/runtime/platform-paths";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { asRead } from "@/test/helpers/as-read";
import type { ServiceTemplate } from "../types";

const template: ServiceTemplate = {
  slug: "demo",
  name: "Demo",
  category: "other",
  icon: "pkg",
  description: "Demo service",
  image: "example/demo:latest",
  defaultPort: 12345,
  path: "/demo/",
  envJson: { DEMO_HOST: "127.0.0.1", EMPTY: "" },
  volumesJson: [{ host: "/opt/demo/data", container: "/data" }],
};

/**
 * Find the argv of the `docker run` execFile call. installService now probes
 * the daemon (`docker --version` / `docker info`) through the same execFile
 * mock before any run, so tests must not assume calls[0] is the container
 * creation.
 */
function dockerRunArgs(): string[] {
  const call = execFileMock.mock.calls.find(
    (c) => c[0] === "docker" && Array.isArray(c[1]) && c[1][0] === "run",
  );
  return call?.[1] as string[];
}

/** The post-start acceptance check's `docker inspect` (status|health|restarts). */
function stateInspectResult(args: string[], health = "") {
  if (args[0] !== "inspect") return "";
  if (args[1] === "--format={{.State.Status}}|{{.Id}}") return `running|${args[2]}\n`;
  return String(args[1]).includes("{{.State.Status}}|") ? `running|${health}|0\n` : "";
}

/** execFile routing helper: default success, with per-argv overrides. */
function routeExecFile(overrides: Record<string, (cb: (error: Error | null, result?: { stdout: string; stderr: string }) => void) => void>) {
  execFileMock.mockImplementation(
    (file: string, args: string[], opts: unknown, cb: (error: Error | null, result?: { stdout: string; stderr: string }) => void) => {
      if (file === "docker" && args[0] && overrides[args[0]]) {
        overrides[args[0]]!(cb);
        return {};
      }
      if (file === "docker" && args[0] !== "run") {
        // Every other docker verb goes through execFile now: answer from the same fixture the
        // sync mock serves, with the real options so timeouts stay assertable.
        try {
          cb(null, { stdout: String(execFileSyncMock(file, args, { ...(opts && typeof opts === "object" ? opts : {}), encoding: "utf8" }) ?? ""), stderr: "" });
        } catch (error) {
          cb(error as Error);
        }
        return {};
      }
      cb(null, { stdout: newId + "\n", stderr: "" });
      return {};
    },
  );
}

describe("quick service docker lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks keeps queued mockImplementationOnce answers: one a test
    // did not consume used to leak into the next test's first docker call.
    ownership.mockReset().mockImplementation(async (_target, _name, _serviceId, check) => check.installId ? newId : oldId);
    mounts.mockReset().mockResolvedValue(undefined);
    // The Docker daemon and this process see the same host directories by default
    // (VControlHub running directly on the Docker host).
    hostDirs.clear();
    for (const [index, path] of ["/opt/demo/data", "/srv/demo/cache", "/srv/demo"].entries()) {
      hostDirs.set(path, { dev: BigInt(2049), ino: BigInt(1000 + index) });
    }
    daemonStat.mockReset().mockImplementation(async (_target: unknown, paths: string[]) =>
      paths.map((path) => {
        const entry = hostDirs.get(path);
        return entry ? { device: String(entry.dev), inode: String(entry.ino), type: "directory" } : null;
      }));
    removeMock.mockReset().mockImplementation(async (path: string) => { hostDirs.delete(path); });
    prismaMock.quickService.findMany.mockReset();
    prismaMock.quickService.update.mockReset().mockResolvedValue({});
    prismaMock.quickService.create.mockReset();
    execFileSyncMock.mockReset();
    execFileMock.mockReset();
    resetQuickServiceProcessStateForTests();
    prismaMock.quickService.findUnique.mockReset();
    prismaMock.quickService.findMany.mockResolvedValue([]);
    prismaMock.$transaction.mockImplementation((fn) => fn(prismaMock));
    busyPorts.clear();
    containerHealthGate.settleMs = 0;
    containerHealthGate.pollMs = 0;
    containerHealthGate.timeoutMs = 0;
    // Every container reports "running, no healthcheck, no restarts" to the
    // post-start acceptance check unless a test says otherwise.
    execFileSyncMock.mockImplementation((_file: string, args: string[]) => stateInspectResult(args));
    routeExecFile({});
    spawnSyncMock.mockImplementation((file: string, args: string[]) => {
      // Route docker logs through the same fixture surface as execFileSync
      // so tests that mock docker CLI output keep working after the
      // implementation switched log tailing to spawnSync.
      try {
        const stdout = execFileSyncMock(file, args, { encoding: "utf8" }) ?? "";
        return { stdout, stderr: "", status: 0 };
      } catch (error) {
        return { error, stdout: "", stderr: "", status: 1 };
      }
    });
  });

  it("aborts reinstallation when the old service snapshot cannot be read", async () => {
    prismaMock.quickService.findUnique.mockRejectedValueOnce(new Error("snapshot unavailable"));
    await expect(installService({ template, userId: "user", customPort: 12345 })).rejects.toThrow("snapshot unavailable");
    expect(prismaMock.quickService.delete).not.toHaveBeenCalled();
    expect(prismaMock.quickService.update).not.toHaveBeenCalled();
    expect(prismaMock.quickService.create).not.toHaveBeenCalled();
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("rejects a malformed catalogue command before renaming or stopping an existing container", async () => {
    const { recreateDockerContainer } = await import("../service-lifecycle-install");
    await expect(recreateDockerContainer("svc", { ...template, command: "'unfinished" }, 18080)).rejects.toThrow();
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it.each([["hub-host", null], ["server-a", "server-a"]])("only lists services with the matching foreign key for %s", async (instanceKey, serverId) => {
    await listQuickServices(instanceKey!, "team-a");
    expect(prismaMock.quickService.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { instanceKey, serverId, ...(serverId && { server: { teamId: "team-a" } }) },
    }));
  });

  it.each([["hub-host", "other"], ["server-a", "other"], ["server-a", null]])("rejects reinstall of a mismatched row before inspecting Docker (%s, %s)", async (instanceKey, serverId) => {
    prismaMock.quickService.findUnique.mockResolvedValueOnce({ slug: template.slug, instanceKey, serverId });
    await expect(installService({ template, target: instanceKey === "hub-host" ? { kind: "local" } : { kind: "remote", serverId: instanceKey! } })).rejects.toBeInstanceOf(ForbiddenError);
    expect(prismaMock.quickService.update).not.toHaveBeenCalled();
    expect(prismaMock.quickService.create).not.toHaveBeenCalled();
    expect(execFileMock).not.toHaveBeenCalled();
    expect(remoteLoader).not.toHaveBeenCalled();
  });

  it.each(["/opt/demo/data", "/opt/demo", "/opt//demo/data/./child", "/opt"])("preserves shared volume data when another service references %s", async (host) => {
    prismaMock.quickService.findUnique.mockResolvedValueOnce({ ...hubIdentity, id: "mine", slug: "demo", volumesJson: '[{"host":"/opt/demo/data"}]' });
    prismaMock.quickService.findMany.mockResolvedValue([{ volumesJson: JSON.stringify([{ host }]) }]);
    await expect(uninstallService("demo", { deleteVolumes: true })).rejects.toThrow(/\/opt\/demo\/data/);
    expect(execFileMock).not.toHaveBeenCalled();
    expect(removeMock).not.toHaveBeenCalled();
    expect(prismaMock.quickService.delete).not.toHaveBeenCalled();
  });

  it("preserves volumes newly referenced while the container was being removed", async () => {
    const volumesJson = '[{"host":"/srv/demo"}]';
    prismaMock.quickService.findUnique.mockResolvedValueOnce({ ...hubIdentity, id: "mine", slug: "demo", volumesJson });
    prismaMock.quickService.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ volumesJson }]);
    await expect(uninstallService("demo", { deleteVolumes: true })).rejects.toThrow(/\/srv\/demo/);
    expect(prismaMock.$executeRaw).toHaveBeenCalled();
    expect(removeMock).not.toHaveBeenCalled();
    expect(prismaMock.quickService.delete).not.toHaveBeenCalled();
  });

  it("runs docker with argv arguments and stores running container id after install", async () => {
    prismaMock.quickService.create.mockResolvedValueOnce({ ...hubIdentity, id: "svc-1", slug: "demo", port: 12345 });
    prismaMock.quickService.update.mockResolvedValueOnce({ id: "svc-1", port: 12345, status: "running", containerId: "accepted" });

    const svc = await installService({ template, userId: "user-1", customPort: 12345 });

    expect(svc).toMatchObject({ port: 12345, status: "running", containerId: "accepted" });
    expect(mounts).toHaveBeenCalledWith({ kind: "local" }, ["/opt/demo/data"]);
    expect(execFileMock).toHaveBeenCalledWith(
      "docker",
      expect.arrayContaining(["run", "-d", "--name", "qs-demo", "-p", "12345:12345", "-v", "/opt/demo/data:/data", "-e", "DEMO_HOST=127.0.0.1", "example/demo:latest"]),
      expect.objectContaining({ timeout: 300_000 }),
      expect.any(Function),
    );
    const dockerArgs = dockerRunArgs();
    expect(dockerArgs).toEqual(expect.arrayContaining(["--label", "com.vcontrolhub.quick-service=true"]));
    expect(dockerArgs).toContain("EMPTY=");
    expect(dockerArgs.join(" ")).not.toContain("'qs-demo'");
    expect(prismaMock.quickService.update).toHaveBeenCalledWith({
      where: { ...hubIdentity, id: "svc-1", slug: "demo" },
      data: { status: "running", containerId: newId, error: null },
    });
  });

  it("restores stored internalPort, extraPorts and command when recreating a removed container", async () => {
    prismaMock.quickService.findUnique.mockResolvedValueOnce({
      ...hubIdentity,
      id: "svc-2",
      slug: "demo",
      name: "Demo",
      category: "other",
      icon: "pkg",
      description: "Demo service",
      image: "example/demo:latest",
      port: 18080,
      path: "/demo/",
      envJson: JSON.stringify({ DEMO_HOST: "localhost" }),
      volumesJson: JSON.stringify([{ host: "/opt/demo/data", container: "/data" }]),
      internalPort: 8080,
      extraPortsJson: JSON.stringify([{ host: 19090, container: 9090 }]),
      command: "serve --safe",
    });
    ownership.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    prismaMock.quickService.update.mockResolvedValue({});

    await startService("demo");

    const dockerArgs = dockerRunArgs();
    expect(dockerArgs).toEqual(expect.arrayContaining(["-p", "18080:8080", "-p", "19090:9090"]));
    expect(dockerArgs.slice(-3)).toEqual(["example/demo:latest", "serve", "--safe"]);
  });

  it("preflights extra host ports before installing a template", async () => {
    // The in-process net probe reports this port as already bound.
    busyPorts.add(19090);

    await expect(asRead(installService({
      template: { ...template, extraPorts: [{ host: 19090, container: 9090 }] },
      customPort: 12345,
    }), "en")).rejects.toThrow("Extra port 19090 is already in use");
    expect(prismaMock.quickService.create).not.toHaveBeenCalled();
  });

  it("rejects unsafe remote templates before docker execution", async () => {
    await expect(
      installService({
        template: {
          ...template,
          envJson: { "BAD;KEY": "value" },
          volumesJson: [{ host: "/var/run/docker.sock", container: "/var/run/docker.sock" }],
        },
        customPort: 12345,
      }),
    ).rejects.toThrow(/Environment variable name|Docker socket/);
    // The validation rejection must happen before any docker run is issued
    // (the daemon preflight probe is allowed).
    expect(execFileMock).not.toHaveBeenCalledWith("docker", expect.arrayContaining(["run"]), expect.anything(), expect.anything());
    expect(prismaMock.quickService.create).not.toHaveBeenCalled();
  });

  it("allows Docker socket only for trusted built-in templates", async () => {
    prismaMock.quickService.create.mockResolvedValueOnce({ id: "svc-4", slug: "portainer", port: 9443 });
    prismaMock.quickService.update.mockResolvedValueOnce({});

    await installService({
      template: {
        ...template,
        slug: "portainer",
        image: "portainer/portainer-ce:latest",
        volumesJson: [{ host: "/var/run/docker.sock", container: "/var/run/docker.sock" }],
        allowDockerSocket: true,
      },
      customPort: 9443,
    });

    const dockerArgs = dockerRunArgs();
    // The host side of the socket mount is platform-resolved (named pipe on
    // Windows Docker Desktop, unix socket on POSIX); container side stays POSIX.
    expect(dockerArgs).toContain(`${hubHostDockerSocketMount()}:/var/run/docker.sock`);
  });

  it("rolls back a failed fresh install container attempt and records the error state", async () => {
    ownership.mockResolvedValueOnce(null);
    prismaMock.quickService.findUnique.mockResolvedValueOnce(null);
    prismaMock.quickService.create.mockResolvedValueOnce({ ...hubIdentity, id: "svc-failed-install", slug: "demo", port: 12345 });
    prismaMock.quickService.delete.mockResolvedValueOnce({});
    routeExecFile({
      // Fail only the container creation; the daemon preflight still succeeds.
      run: (cb) => cb(Object.assign(new Error("docker run failed"), { stderr: "image pull denied" })),
    });

    await expect(asRead(installService({ template, userId: "user-1", customPort: 12345 }))).rejects.toThrow("安装失败：image pull denied");

    expect(execFileSyncMock).toHaveBeenCalledWith("docker", ["rm", "-f", newId], expect.objectContaining({ timeout: 15_000, encoding: "utf8" }));
    expect(prismaMock.quickService.delete).toHaveBeenCalledWith({ where: { ...hubIdentity, id: "svc-failed-install", slug: "demo" } });
    expect(writeAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({
      action: "quick_service.install.failed",
      detail: expect.objectContaining({
        phase: "container-start",
        rollback: "deleted",
        diff: expect.objectContaining({ after: expect.objectContaining({ status: "deleted" }) }),
      }),
    }));
  });

  it("keeps failed install cleanup best-effort when removing the partial container also fails", async () => {
    ownership.mockResolvedValueOnce(null);
    prismaMock.quickService.findUnique.mockResolvedValueOnce(null);
    prismaMock.quickService.create.mockResolvedValueOnce({ ...hubIdentity, id: "svc-cleanup-failed", slug: "demo", port: 12345 });
    prismaMock.quickService.delete.mockResolvedValueOnce({});
    routeExecFile({
      run: (cb) => cb(new Error("network timeout")),
    });
    execFileSyncMock.mockImplementation((file: string, args: string[]) => {
      if (file === "docker" && args[0] === "rm") throw new Error("cleanup denied");
      return "";
    });

    await expect(installService({ template, userId: "user-1", customPort: 12345 })).rejects.toThrow("清理残留容器失败");
    expect(prismaMock.quickService.delete).toHaveBeenCalledWith({ where: { ...hubIdentity, id: "svc-cleanup-failed", slug: "demo" } });
    expect(writeAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({
      action: "quick_service.install.failed",
      detail: expect.objectContaining({ error: expect.stringContaining("清理残留容器失败"), rollback: "deleted" }),
    }));
  });

  it("restores the previous service config when reinstalling over an existing row fails", async () => {
    const before = {
      ...hubIdentity,
      id: "svc-existing",
      slug: "demo",
      status: "running",
      port: 18080,
      containerId: "oldcontainer1",
      image: "example/demo:old",
      path: "/old/",
      internalPort: 8080,
      extraPortsJson: JSON.stringify([{ host: 19090, container: 9090 }]),
      command: "serve --old",
      envJson: JSON.stringify({ OLD: "1" }),
      volumesJson: JSON.stringify([{ host: "/opt/old", container: "/data" }]),
      error: null,
    };
    prismaMock.quickService.findUnique.mockResolvedValueOnce(before);
    prismaMock.quickService.update.mockResolvedValueOnce({ ...hubIdentity, id: "svc-existing", slug: "demo", port: 12345 });
    routeExecFile({
      run: (cb) => cb(Object.assign(new Error("docker run failed"), { stderr: "image pull denied" })),
    });
    prismaMock.quickService.update.mockResolvedValueOnce({});

    await expect(asRead(installService({ template, userId: "user-1", customPort: 12345 }))).rejects.toThrow("安装失败");

    expect(prismaMock.quickService.update).toHaveBeenCalledWith({
      where: { ...hubIdentity, id: "svc-existing", slug: "demo" },
      data: expect.objectContaining({
        status: "running",
        port: 18080,
        containerId: "oldcontainer1",
        image: "example/demo:old",
        path: "/old/",
        internalPort: 8080,
        extraPortsJson: before.extraPortsJson,
        command: "serve --old",
        envJson: before.envJson,
        volumesJson: before.volumesJson,
        error: null,
      }),
    });
    expect(writeAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({
      action: "quick_service.install.failed",
      detail: expect.objectContaining({
        rollback: "running",
        diff: expect.objectContaining({
          // The audit entry names the variables but never carries their values (generated admin passwords).
          before: expect.objectContaining({ image: "example/demo:old", envJson: JSON.stringify({ OLD: "***" }) }),
          after: expect.objectContaining({ image: "example/demo:old", rollbackReason: "restore-previous-service-row" }),
        }),
      }),
    }));
  });

  it("keeps the DB record and marks uninstall errors when docker removal fails", async () => {
    prismaMock.quickService.findUnique.mockResolvedValueOnce({ ...hubIdentity, id: "svc-3", slug: "demo" });
    execFileSyncMock.mockImplementationOnce(() => {
      throw new Error("docker daemon unavailable");
    });
    prismaMock.quickService.update.mockResolvedValueOnce({});

    await expect(asRead(uninstallService("demo"))).rejects.toThrow("卸载失败");
    expect(prismaMock.quickService.delete).not.toHaveBeenCalled();
    expect(prismaMock.quickService.update).toHaveBeenCalledWith({
      where: { instanceKey_slug: { instanceKey: "hub-host", slug: "demo" } },
      data: expect.objectContaining({ status: "error" }),
    });
  });

  it("can remove service host data directories when uninstall requests volume deletion", async () => {
    prismaMock.quickService.findUnique.mockResolvedValueOnce({
      ...hubIdentity,
      id: "svc-4",
      slug: "demo",
      volumesJson: JSON.stringify([
        { host: "/opt/demo/data", container: "/data" },
        { host: "/srv/demo/cache/", container: "/cache" },
        { host: "/etc/localtime", container: "/etc/localtime:ro" },
      ]),
    });

    await uninstallService("demo", { deleteVolumes: true });

    expect(execFileSyncMock).toHaveBeenCalledWith("docker", ["rm", "-f", oldId], expect.objectContaining({ timeout: 15_000, encoding: "utf8" }));
    expect(removeMock).toHaveBeenCalledWith("/opt/demo/data", { recursive: true, force: true });
    expect(removeMock).toHaveBeenCalledWith("/srv/demo/cache", { recursive: true, force: true });
    expect(removeMock).not.toHaveBeenCalledWith("/etc/localtime", expect.anything());
    expect(prismaMock.quickService.delete).toHaveBeenCalledWith({ where: { instanceKey_slug: { instanceKey: "hub-host", slug: "demo" } } });
  });

  it("preserves service host data directories by default when uninstalling", async () => {
    prismaMock.quickService.findUnique.mockResolvedValueOnce({
      ...hubIdentity,
      id: "svc-4b",
      slug: "demo",
      volumesJson: JSON.stringify([{ host: "/opt/demo/data", container: "/data" }]),
    });

    await uninstallService("demo");

    expect(removeMock).not.toHaveBeenCalled();
    expect(prismaMock.quickService.delete).toHaveBeenCalledWith({ where: { instanceKey_slug: { instanceKey: "hub-host", slug: "demo" } } });
  });

  it("marks the service error when recreating a missing container fails", async () => {
    prismaMock.quickService.findUnique.mockResolvedValueOnce({
      ...hubIdentity,
      id: "svc-5",
      slug: "demo",
      name: "Demo",
      category: "other",
      icon: "pkg",
      description: "Demo service",
      image: "example/demo:latest",
      port: 18080,
      path: "/demo/",
      envJson: JSON.stringify({}),
      volumesJson: JSON.stringify([]),
      internalPort: null,
      extraPortsJson: JSON.stringify([]),
      command: null,
    });
    ownership.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    execFileMock.mockImplementationOnce((_file: string, _args: string[], _opts: unknown, cb: (error: Error | null, result?: { stdout: string; stderr: string }) => void) => {
      cb(new Error("docker daemon unavailable"));
      return {};
    });
    prismaMock.quickService.update.mockResolvedValue({});

    await expect(asRead(startService("demo"))).rejects.toThrow("启动失败");
    expect(prismaMock.quickService.update).toHaveBeenCalledWith({
      where: { instanceKey_slug: { instanceKey: "hub-host", slug: "demo" } },
      data: { status: "error", error: expect.stringContaining("docker daemon unavailable") },
    });
  });

  it("clears stale lifecycle errors after a successful start or stop", async () => {
    // startService/stopService now call captureQuickServiceSnapshot
    // (extra findUnique) before the existing lifecycle mutation, so the
    // fixture has to be available for every read inside the operation.
    prismaMock.quickService.findUnique.mockResolvedValue({ ...hubIdentity, id: "svc-6", slug: "demo", status: "stopped", port: 18080, containerId: "abcdef123456", image: "example/demo:latest" });
    prismaMock.quickService.update.mockResolvedValue({});

    await startService("demo");
    await stopService("demo");

    expect(prismaMock.quickService.update).toHaveBeenNthCalledWith(1, {
      where: { instanceKey_slug: { instanceKey: "hub-host", slug: "demo" } },
      data: { status: "running", error: null },
    });
    expect(prismaMock.quickService.update).toHaveBeenNthCalledWith(2, {
      where: { instanceKey_slug: { instanceKey: "hub-host", slug: "demo" } },
      data: { status: "stopped", error: null },
    });
    expect(writeAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({ action: "quick_service.start.started" }));
    expect(writeAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({ action: "quick_service.start.succeeded" }));
    expect(writeAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({ action: "quick_service.stop.started" }));
    expect(writeAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({ action: "quick_service.stop.succeeded" }));
  });

  it("audits uninstall failures before surfacing docker errors", async () => {
    prismaMock.quickService.findUnique.mockResolvedValueOnce({ ...hubIdentity, id: "svc-7", slug: "demo" });
    execFileSyncMock.mockImplementationOnce(() => {
      throw Object.assign(new Error("docker daemon unavailable"), { stderr: "permission denied" });
    });
    prismaMock.quickService.update.mockResolvedValueOnce({});

    await expect(asRead(uninstallService("demo"))).rejects.toThrow("卸载失败：permission denied");

    expect(writeAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({ action: "quick_service.uninstall.started" }));
    expect(writeAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({
      action: "quick_service.uninstall.failed",
      severity: "WARNING",
      detail: expect.objectContaining({ slug: "demo", error: "permission denied" }),
    }));
  });

  it("rejects concurrent operations on the same service slug", async () => {
    let releaseInstall!: () => void;
    // Pause only the container creation so install holds the lock at the
    // docker run stage; the daemon preflight still resolves.
    routeExecFile({
      run: (cb) => {
        releaseInstall = () => cb(null, { stdout: newId + "\n", stderr: "" });
        // deliberately do not call cb yet
      },
    });
    prismaMock.quickService.update.mockResolvedValueOnce({ ...hubIdentity, id: "svc-lock", slug: "demo", port: 12345 });
    prismaMock.quickService.update.mockResolvedValue({});
    // install now calls captureQuickServiceSnapshot (extra
    // findUnique) before the upsert, so the pre-install lock guard
    // still has to acquire the snapshot for a real existing row.
    prismaMock.quickService.findUnique.mockResolvedValueOnce({ ...hubIdentity, id: "svc-lock", slug: "demo", status: "installing", port: 12345, containerId: null, image: "example/demo:latest" });

    const installing = installService({ template, userId: "user-1", customPort: 12345 });
    // Wait until install has progressed past port/upsert into docker run (holds the lock).
    for (let i = 0; i < 50 && typeof releaseInstall !== "function"; i++) {
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(typeof releaseInstall).toBe("function");
    await expect(asRead(startService("demo"), "en")).rejects.toThrow("Service demo is busy with another operation");
    // startService must not have read the row because the lock was
    // already held by the install in flight (only install's snapshot findUnique).
    expect(prismaMock.quickService.findUnique).toHaveBeenCalledTimes(1);

    releaseInstall();
    await installing;
  });

  it("updates a service by pulling its image and recreating the container", async () => {
    prismaMock.quickService.findUnique.mockResolvedValueOnce({
      ...hubIdentity,
      id: "svc-update",
      slug: "demo",
      name: "Demo",
      category: "other",
      icon: "pkg",
      description: "Demo service",
      image: "example/demo:latest",
      port: 18080,
      path: "/demo/",
      envJson: JSON.stringify({ DEMO_HOST: "localhost" }),
      volumesJson: JSON.stringify([{ host: "/opt/demo/data", container: "/data" }]),
      internalPort: 8080,
      extraPortsJson: JSON.stringify([]),
      command: null,
      status: "running",
    });
    prismaMock.quickService.update.mockResolvedValue({});
    execFileSyncMock.mockImplementation((file: string, args: string[]) => {
      if (file === "docker" && stateInspectResult(args)) return stateInspectResult(args, "healthy");
      if (file === "docker" && args[0] === "inspect") return "healthy\n";
      if (file === "docker" && args[0] === "logs") return "old line\nservice ready\n";
      return "";
    });

    await expect(updateService("demo")).resolves.toEqual({ status: "running", health: "healthy", logTail: "old line\nservice ready" });

    expect(execFileSyncMock).toHaveBeenCalledWith("docker", ["pull", "example/demo:latest"], expect.objectContaining({ timeout: 300_000, encoding: "utf8" }));
    expect(execFileSyncMock).toHaveBeenCalledWith("docker", ["stop", oldId], expect.objectContaining({ timeout: 30_000, encoding: "utf8" }));
    expect(prismaMock.quickService.update).toHaveBeenCalledWith({ where: { instanceKey_slug: { instanceKey: "hub-host", slug: "demo" } }, data: { status: "installing", error: null } });
    const dockerArgs = dockerRunArgs();
    expect(dockerArgs).toEqual(expect.arrayContaining(["run", "-d", "--name", "qs-demo", "-p", "18080:8080", "example/demo:latest"]));
    expect(prismaMock.quickService.update).toHaveBeenCalledWith({
      where: { ...hubIdentity, id: "svc-update", slug: "demo" },
      data: { status: "running", containerId: newId, error: null },
    });
    expect(writeAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({ action: "quick_service.update.started" }));
    expect(writeAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({
      action: "quick_service.update.succeeded",
      detail: expect.objectContaining({ slug: "demo", image: "example/demo:latest", health: "healthy" }),
    }));
  });

  it("marks update failures as service errors", async () => {
    prismaMock.quickService.findUnique.mockResolvedValueOnce({
      ...hubIdentity,
      id: "svc-update-fail",
      slug: "demo",
      name: "Demo",
      category: "other",
      icon: "pkg",
      description: "Demo service",
      image: "example/demo:latest",
      port: 18080,
      path: "/demo/",
      envJson: JSON.stringify({}),
      volumesJson: JSON.stringify([]),
      internalPort: null,
      extraPortsJson: JSON.stringify([]),
      command: null,
      status: "stopped",
    });
    execFileSyncMock.mockImplementationOnce(() => {
      throw Object.assign(new Error("pull failed"), { stderr: "manifest unknown" });
    });
    prismaMock.quickService.update.mockResolvedValue({});

    await expect(asRead(updateService("demo"))).rejects.toThrow("更新失败：manifest unknown");
    expect(prismaMock.quickService.update).toHaveBeenCalledWith({
      where: { instanceKey_slug: { instanceKey: "hub-host", slug: "demo" } },
      data: { status: "error", error: encodeStructuredMessage({ code: "backend.quick-service.updateFailedWithMessage", params: { message: "manifest unknown" } }) },
    });
    expect(writeAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({
      action: "quick_service.update.failed",
      severity: "WARNING",
      detail: expect.objectContaining({ slug: "demo", error: "manifest unknown" }),
    }));
  });

  it("rejects lifecycle operations while a service is still installing", async () => {
    // uninstallService now calls captureQuickServiceSnapshot
    // (extra findUnique) before the assertServiceNotBusy guard, so the
    // installing-state row must be readable from the fixture.
    prismaMock.quickService.findUnique.mockResolvedValue({ ...hubIdentity, id: "svc-installing", slug: "demo", status: "installing", port: 12345, containerId: null, image: "example/demo:latest" });

    await expect(asRead(uninstallService("demo"), "en")).rejects.toThrow("Service demo is still being installed");
    expect(execFileSyncMock).not.toHaveBeenCalledWith("docker", expect.arrayContaining(["rm", "-f", oldId]), expect.anything());
    expect(prismaMock.quickService.delete).not.toHaveBeenCalled();
  });

  it("reports actionable Docker environment guidance before install attempts", async () => {
    execFileMock.mockImplementationOnce(
      (_file: string, _args: string[], _opts: unknown, cb: (error: Error | null) => void) => {
        cb(Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" }));
        return {};
      },
    );

    await expect(getDockerEnvironmentStatus()).resolves.toEqual(expect.objectContaining({
      available: false,
      dockerIssue: "client", installHint: expect.stringContaining("docker version"),
    }));
  });

  it("returns invalid for out-of-range port checks without shelling out", async () => {
    await expect(checkPort(70000)).resolves.toEqual({ available: false, usedBy: null });
    expect(execFileMock).not.toHaveBeenCalled();
    expect(execFileSyncMock).not.toHaveBeenCalled();
  });

  it("checks listening ports with argv-based ss execution instead of shell grep", async () => {
    openProc.mockResolvedValueOnce({
      read: async (buffer: Buffer) => ({ bytesRead: buffer.write("node\0server.js\0") }), close: async () => undefined,
    });
    execFileMock.mockImplementation(
      (file: string, _args: string[], _opts: unknown, cb: (error: Error | null, result?: { stdout: string; stderr: string }) => void) => {
        if (file === "ss") {
          cb(null, { stdout: "LISTEN 0 128 0.0.0.0:12345 0.0.0.0:* users:((\"node\",pid=4242,fd=18))\n", stderr: "" });
          return {};
        }
        cb(null, { stdout: "", stderr: "" });
        return {};
      },
    );

    await expect(checkPort(12345)).resolves.toEqual({ available: false, usedBy: "node server.js" });
    expect(execFileMock).toHaveBeenCalledWith("ss", ["-tlnpH"], expect.any(Object), expect.any(Function));
    expect(execFileMock).not.toHaveBeenCalledWith(expect.stringContaining("grep"), expect.anything(), expect.anything(), expect.anything());
  });

  it("does not call a container stopped when Docker could not be asked", async () => {
    // A timeout or an unreachable daemon says nothing about the container.
    prismaMock.quickService.findUnique.mockResolvedValueOnce({ ...hubIdentity, id: "svc-sync", slug: "demo", status: "running" });
    execFileSyncMock.mockImplementationOnce(() => {
      throw Object.assign(new Error("Command failed: docker inspect"), {
        stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\n",
        stdout: "",
      });
    });
    prismaMock.quickService.update.mockResolvedValue({});

    await expect(syncServiceStatus("demo")).rejects.toThrow(/Cannot connect to the Docker daemon/);
    expect(prismaMock.quickService.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "stopped" }) }));
    expect(writeAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({ action: "quick_service.sync.failed" }));
  });

  it("gives the reserved port back when an install fails before the container is created", async () => {
    prismaMock.quickService.findUnique.mockResolvedValue(null);
    prismaMock.quickService.create.mockResolvedValueOnce({ ...hubIdentity, id: "fixture", slug: "demo" });
    mounts.mockImplementationOnce(() => {
      throw Object.assign(new Error("EACCES: permission denied, mkdir '/opt/demo/data'"), { code: "EACCES" });
    });
    await expect(installService({ template, userId: "user-1", customPort: 12345 })).rejects.toThrow(/EACCES/);

    // The same port is free for the next attempt (it stayed reserved in this process).
    prismaMock.quickService.create.mockResolvedValueOnce({ ...hubIdentity, id: "svc-1", slug: "demo", port: 12345 });
    prismaMock.quickService.update.mockResolvedValueOnce({ port: 12345, status: "running" });
    await expect(installService({ template, userId: "user-1", customPort: 12345 })).resolves.toMatchObject({ port: 12345 });
  });

  it("keeps the row of a running replacement when only its final save fails", async () => {
    // The new container passed acceptance and the old one is gone: rolling
    // the row back would describe a container that no longer exists.
    const before = { ...hubIdentity, id: "svc-existing", slug: "demo", status: "running", port: 18080, containerId: "oldcontainer1", image: "example/demo:old", path: "/", internalPort: null, extraPortsJson: "[]", command: null, envJson: "{}", volumesJson: "[]", error: null };
    prismaMock.quickService.findUnique.mockResolvedValue(before);
    prismaMock.quickService.update.mockResolvedValueOnce({ ...hubIdentity, id: "svc-existing", slug: "demo", port: 12345 });
    prismaMock.quickService.update.mockRejectedValue(new Error("database connection lost"));

    await expect(installService({ template, userId: "user-1", customPort: 12345 })).rejects.toThrow(/database connection lost/);
    expect(prismaMock.quickService.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ containerId: "oldcontainer1" }) }));
    expect(prismaMock.quickService.delete).not.toHaveBeenCalled();
    expect(writeAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({
      action: "quick_service.install.failed",
      detail: expect.objectContaining({ phase: "finalize" }),
    }));
    prismaMock.quickService.update.mockReset();
  });

  it("status sync records the container that runs now, clearing a stuck install", async () => {
    // An install whose final save failed left "installing" and the replaced container's id.
    prismaMock.quickService.findUnique.mockResolvedValueOnce({ ...hubIdentity, id: "svc-sync", slug: "demo", status: "installing", containerId: "oldcontainer1" });
    ownership.mockResolvedValueOnce(newId);
    execFileSyncMock.mockImplementationOnce(() => `running|${newId}\n`);
    prismaMock.quickService.update.mockResolvedValueOnce({});

    await expect(syncServiceStatus("demo")).resolves.toBe("running");
    expect(prismaMock.quickService.update).toHaveBeenCalledWith({
      where: { instanceKey_slug: { instanceKey: "hub-host", slug: "demo" } },
      data: { status: "running", error: null, containerId: newId },
    });
  });

  it("treats missing quick-service containers as stopped during status sync instead of surfacing docker inspect noise", async () => {
    prismaMock.quickService.findUnique.mockResolvedValueOnce({ ...hubIdentity, id: "svc-sync", slug: "demo" });
    ownership.mockResolvedValueOnce(null);
    prismaMock.quickService.update.mockResolvedValueOnce({});

    await expect(syncServiceStatus("demo")).resolves.toBe("stopped");
    expect(ownership).toHaveBeenCalledWith({ kind: "local" }, "qs-demo", "svc-sync", { storedId: undefined, reconcile: false });
    expect(prismaMock.quickService.update).toHaveBeenCalledWith({ where: { instanceKey_slug: { instanceKey: "hub-host", slug: "demo" } }, data: { status: "stopped", containerId: null } });
    expect(writeAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({ action: "quick_service.sync.started" }));
    expect(writeAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({
      action: "quick_service.sync.succeeded",
      detail: expect.objectContaining({ slug: "demo", status: "stopped", missingContainer: true }),
    }));
  });

  // Lifecycle audit diff records

  it("records a before/after diff on successful install so operators can see the new state", async () => {
    // Pre-existing failed install row → re-installing it should
    // snapshot the previous "error" row and the audit "started" entry
    // must carry that as the diff.before.
    prismaMock.quickService.findUnique.mockResolvedValueOnce({ ...hubIdentity, id: "svc-diff", slug: "demo", status: "error", port: 12345, containerId: null, image: "example/demo:latest", error: "image pull denied" });
    prismaMock.quickService.update.mockResolvedValueOnce({ ...hubIdentity, id: "svc-diff", slug: "demo", port: 12345 });
    prismaMock.quickService.update.mockResolvedValueOnce({});

    await installService({ template, userId: "user-1", customPort: 12345 });

    expect(writeAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({
      action: "quick_service.install.started",
      detail: expect.objectContaining({
        diff: expect.objectContaining({
          before: expect.objectContaining({ status: "error", port: 12345, error: "image pull denied" }),
        }),
      }),
    }));
  });

  it("records a real before/after diff on successful install and includes the new container id", async () => {
    // New install path (no pre-existing row) → diff.before is null and
    // the "succeeded" audit carries the running state.
    prismaMock.quickService.findUnique.mockResolvedValueOnce(null);
    prismaMock.quickService.create.mockResolvedValueOnce({ ...hubIdentity, id: "svc-fresh", slug: "demo", port: 12345 });
    prismaMock.quickService.update.mockResolvedValueOnce({});

    await installService({ template, userId: "user-1", customPort: 12345 });
    await vi.waitFor(() => {
      expect(writeAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({
        action: "quick_service.install.succeeded",
        detail: expect.objectContaining({
          diff: expect.objectContaining({
            after: expect.objectContaining({ status: "running", port: 12345, containerId: newId }),
          }),
        }),
      }));
    });
  });

  it("records the before/after diff on uninstall so the deleted intent is auditable", async () => {
    prismaMock.quickService.findUnique
      .mockResolvedValueOnce({ ...hubIdentity, id: "svc-uninst", slug: "demo", status: "running", port: 18080, containerId: "abcdef123456", image: "example/demo:latest" })
      .mockResolvedValueOnce({ ...hubIdentity, id: "svc-uninst", slug: "demo", status: "running", port: 18080, containerId: "abcdef123456", image: "example/demo:latest" });
    prismaMock.quickService.delete.mockResolvedValueOnce({});

    await uninstallService("demo");

    expect(writeAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({
      action: "quick_service.uninstall.started",
      detail: expect.objectContaining({
        diff: expect.objectContaining({
          before: expect.objectContaining({ status: "running", port: 18080, containerId: "abcdef123456" }),
        }),
      }),
    }));
    expect(writeAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({
      action: "quick_service.uninstall.succeeded",
      detail: expect.objectContaining({
        diff: expect.objectContaining({
          before: expect.objectContaining({ status: "running", port: 18080 }),
          after: expect.objectContaining({ status: "deleted" }),
        }),
      }),
    }));
  });

  it("rolls back a partial uninstall when the DB delete fails and audits the rollback", async () => {
    // The container is already removed but the DB row deletion fails
    // (e.g. transient connection drop) → the row must be kept with
    // status=stopped and the diff must capture the rollback intent.
    prismaMock.quickService.findUnique
      .mockResolvedValueOnce({ ...hubIdentity, id: "svc-uninst-partial", slug: "demo", status: "running", port: 18080, containerId: "abcdef123456", image: "example/demo:latest" })
      .mockResolvedValueOnce({ ...hubIdentity, id: "svc-uninst-partial", slug: "demo", status: "running", port: 18080, containerId: "abcdef123456", image: "example/demo:latest" });
    prismaMock.quickService.delete.mockRejectedValueOnce(Object.assign(new Error("db connection lost"), { code: "P1001" }));
    prismaMock.quickService.update.mockResolvedValue({});

    await expect(asRead(uninstallService("demo"))).rejects.toThrow("容器已删除，但数据库记录保留");

    expect(prismaMock.quickService.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { instanceKey_slug: { instanceKey: "hub-host", slug: "demo" } },
        data: expect.objectContaining({ status: "stopped" }),
      }),
    );
    expect(writeAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({
      action: "quick_service.uninstall.failed",
      detail: expect.objectContaining({
        phase: "db-delete",
        diff: expect.objectContaining({
          before: expect.objectContaining({ status: "running" }),
          after: expect.objectContaining({ status: "stopped" }),
        }),
      }),
    }));
  });

  it("records a failed-install audit when the prisma upsert itself throws", async () => {
    // install's pre-container mutation (prisma.upsert) used to
    // leave a dangling "started" audit with no "failed" sibling. The
    // refactor wraps the upsert in try/catch and records the diff so
    // operators can see the attempted state transition.
    prismaMock.quickService.findUnique.mockResolvedValueOnce({ ...hubIdentity, id: "svc-upsert-fail", slug: "demo", status: "error", port: 12345, containerId: null, image: "example/demo:latest", error: "stale row" });
    prismaMock.quickService.update.mockRejectedValueOnce(new Error("connection refused"));

    await expect(asRead(installService({ template, userId: "user-1", customPort: 12345 }))).rejects.toThrow("安装失败：connection refused");

    expect(writeAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({
      action: "quick_service.install.failed",
      severity: "WARNING",
      detail: expect.objectContaining({
        phase: "upsert",
        diff: expect.objectContaining({
          before: expect.objectContaining({ status: "error", error: "stale row" }),
          after: expect.objectContaining({ status: "error", port: 12345, error: "connection refused" }),
        }),
      }),
    }));
  });

  it("records the before/after diff on stop and update", async () => {
    // stop: stopped-from-running should round-trip both sides in the diff.
    prismaMock.quickService.findUnique
      .mockResolvedValueOnce({ ...hubIdentity, id: "svc-stop", slug: "demo", status: "running", port: 18080, containerId: "abcdef123456", image: "example/demo:latest" })
      .mockResolvedValueOnce({ ...hubIdentity, id: "svc-stop", slug: "demo", status: "running", port: 18080, containerId: "abcdef123456", image: "example/demo:latest" });
    prismaMock.quickService.update.mockResolvedValue({});
    await stopService("demo");
    expect(writeAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({
      action: "quick_service.stop.succeeded",
      detail: expect.objectContaining({
        diff: expect.objectContaining({
          before: expect.objectContaining({ status: "running", port: 18080 }),
          after: expect.objectContaining({ status: "stopped" }),
        }),
      }),
    }));

    // update: a successful image pull should diff the new image in after.
    vi.clearAllMocks();
    execFileSyncMock.mockReturnValue("");
    routeExecFile({ run: (cb) => cb(null, { stdout: newId + "\n", stderr: "" }) });
    writeAuditLogMock.mockResolvedValue(undefined);
    prismaMock.quickService.findUnique.mockResolvedValueOnce({ ...hubIdentity, id: "svc-upd", slug: "demo", name: "Demo", category: "other", icon: "pkg", description: "Demo", image: "example/demo:new", port: 18080, path: "/demo/", envJson: "{}", volumesJson: "[]", internalPort: null, extraPortsJson: "[]", command: null, status: "running" });
    prismaMock.quickService.update.mockResolvedValue({});
    execFileSyncMock.mockImplementation((file: string, args: string[]) => {
      if (file === "docker" && stateInspectResult(args)) return stateInspectResult(args, "healthy");
      if (file === "docker" && args[0] === "inspect") return "healthy\n";
      if (file === "docker" && args[0] === "logs") return "ready\n";
      return "";
    });

    await updateService("demo");
    expect(writeAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({
      action: "quick_service.update.succeeded",
      detail: expect.objectContaining({
        diff: expect.objectContaining({
          after: expect.objectContaining({ status: "running", image: "example/demo:new", health: "healthy" }),
        }),
      }),
    }));
  });
});

describe("lifecycle validates the stored Docker target", () => {
  const requester = { createdBy: "operator", teamId: "team-a" };

  it.each([
    ["start", () => startService("demo", "server-a", requester)],
    ["stop", () => stopService("demo", "server-a", requester)],
    ["update", () => updateService("demo", "server-a", requester)],
    ["sync", () => syncServiceStatus("demo", "server-a", requester)],
    ["uninstall", () => uninstallService("demo", { instanceKey: "server-a", requester, deleteVolumes: true })],
  ])("rejects mismatched persisted targets before %s can run Docker", async (_name, operation) => {
    vi.clearAllMocks();
    prismaMock.quickService.findUnique.mockResolvedValue({ slug: "demo", instanceKey: "server-a", serverId: "server-b" });

    await expect(operation()).rejects.toBeInstanceOf(ForbiddenError);
    expect(execFileMock).not.toHaveBeenCalled();
    expect(remoteCommandMock).not.toHaveBeenCalled();
    expect(removeMock).not.toHaveBeenCalled();
  });

  it("stops update before remote recreation if the server moves after the pull", async () => {
    vi.clearAllMocks();
    const endpoint = { host: "server-a.test", port: 22, username: "operator", hostKeySha256: "pin", managementMode: "DIRECT", agentTokenHash: null };
    const actual = await vi.importActual<typeof import("../container-ownership")>("../container-ownership");
    ownership.mockImplementation(actual.ownedContainer);
    let owner = "team-a";
    loadOwnerMock.mockResolvedValue({ userId: "operator", roles: [], permissions: ["docker:manage"], currentTeamId: owner });
    prismaMock.server.findFirst.mockResolvedValue({ teamId: owner, ...endpoint });
    prismaMock.quickService.findUnique.mockResolvedValue({ ...template, port: 12345, status: "running", id: "svc", instanceKey: "server-a", serverId: "server-a", envJson: "{}", volumesJson: "[]" });
    remoteLoader.mockImplementation(async (id: string, expectedTeamId: string) => {
      if (expectedTeamId !== owner) throw new Error("Server transferred");
      return { server: { id, name: id }, ssh: { expectedIdentity: { serverId: id, teamId: owner } } };
    });
    remoteCommandMock.mockImplementation(async () => {
      owner = "team-b";
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    await expect(updateService("demo", "server-a", requester)).rejects.toThrow(/Server transferred/);
    expect(remoteLoader.mock.calls).toEqual([["server-a", "team-a", endpoint], ["server-a", "team-a", endpoint]]);
    expect(remoteCommandMock).toHaveBeenCalledTimes(1);
    expect(remoteCommandMock).toHaveBeenCalledWith(expect.objectContaining({ command: expect.stringContaining("pull"), expectedIdentity: { serverId: "server-a", teamId: "team-a" } }));
  });

  it("checks the operator's current server access on the valid persisted target", async () => {
    vi.clearAllMocks();
    prismaMock.quickService.findUnique.mockResolvedValue({ slug: "demo", instanceKey: "server-a", serverId: "server-a" });
    loadOwnerMock.mockResolvedValue({ userId: "operator", roles: [], permissions: ["docker:manage"], currentTeamId: "team-a" });
    prismaMock.server.findFirst.mockResolvedValue(null);

    await expect(startService("demo", "server-a", requester)).rejects.toBeInstanceOf(ForbiddenError);
    expect(loadOwnerMock).toHaveBeenCalledWith("operator", "team-a");
    expect(prismaMock.server.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { AND: [{ id: "server-a", enabled: true, teamId: "team-a" }, expect.any(Object)] },
    }));
    expect(remoteCommandMock).not.toHaveBeenCalled();
  });
});
