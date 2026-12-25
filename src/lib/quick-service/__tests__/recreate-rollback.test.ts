import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Quick-service recreate/start against an in-memory Docker daemon. The
 * assertions are about which containers exist and run afterwards: the previous
 * container must survive every injected failure (daemon error on inspect,
 * rename refused, new container exiting or unhealthy, bookkeeping failure
 * after a successful start).
 */
type Container = { id: string; image: string; state: "running" | "exited"; health: string; restarts: number; instance?: string; install?: string; managed?: boolean };

const { docker, prismaMock, faults } = vi.hoisted(() => ({
  docker: new Map<string, Container>(),
  faults: {
    inspectError: "" as string,
    renameError: "" as string,
    startError: "" as string,
    /** State an existing container is left in by `docker start`. */
    startLeaves: "running" as Container["state"],
    newContainer: { state: "running", health: "", restarts: 0 } as Pick<Container, "state" | "health" | "restarts">,
  },
  prismaMock: {
    quickService: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })), upsert: vi.fn(), delete: vi.fn() },
    auditLog: { findMany: vi.fn() },
  },
}));

function dockerError(stderr: string) {
  return Object.assign(new Error(`Command failed: docker\n${stderr}`), { stderr });
}

function dockerSync(args: string[]): string {
  const [verb, ...rest] = args;
  const resolve = (ref: string) => [...docker].find(([, c]) => c.id === ref)?.[0] ?? ref;
  const name = resolve(rest.at(-1)!);
  switch (verb) {
    case "inspect": {
      if (faults.inspectError) throw dockerError(faults.inspectError);
      const container = docker.get(name);
      if (!container) throw dockerError(`Error: No such object: ${name}`);
      if (rest.includes("--type=container")) return [container.id, String(container.managed !== false), container.instance ?? "", container.install ?? ""].join("|");
      if (rest[0] === "--format={{.State.Status}}|{{.Id}}") return `${container.state}|${container.id}\n`;
      if (String(rest[0]).includes("{{.State.Status}}|")) return `${container.state}|${container.health}|${container.restarts}\n`;
      return `${container.id}\n`;
    }
    case "rm":
      docker.delete(name);
      return "";
    case "rename": {
      if (faults.renameError) throw dockerError(faults.renameError);
      const from = resolve(rest[0]!);
      const to = rest[1]!;
      const container = docker.get(from!);
      if (!container) throw dockerError(`Error response from daemon: No such container: ${from}`);
      docker.delete(from!);
      docker.set(to!, container);
      return "";
    }
    case "stop": {
      const container = docker.get(name);
      if (container) container.state = "exited";
      return "";
    }
    case "start": {
      if (faults.startError) throw dockerError(faults.startError);
      const container = docker.get(name);
      if (!container) throw dockerError(`Error response from daemon: No such container: ${name}`);
      container.state = faults.startLeaves;
      return "";
    }
    case "logs":
      return "log line\n";
    default:
      return "";
  }
}

vi.mock("@/lib/db", () => ({ prisma: prismaMock }));
vi.mock("@/lib/auth/audit-log", () => ({ writeAuditLog: vi.fn() }));
vi.mock("@/lib/notification/service", () => ({ createNotification: vi.fn() }));
vi.mock("child_process", () => {
  const execFileSync = vi.fn((_file: string, args: string[]) => dockerSync(args));
  const spawnSync = vi.fn((_file: string, args: string[]) => ({ stdout: dockerSync(args), stderr: "", status: 0 }));
  const execFile = vi.fn((_file: string, args: string[], _opts: unknown, cb: (error: Error | null, result?: { stdout: string; stderr: string }) => void) => {
    if (args[0] === "run") {
      const name = args[args.indexOf("--name") + 1]!;
      if (docker.has(name)) {
        cb(dockerError(`Error response from daemon: Conflict. The container name "/${name}" is already in use`));
        return {};
      }
      docker.set(name, { id: "b".repeat(64), image: "new", instance: args.find(a => a.startsWith("com.vcontrolhub.quick-service.instance="))?.split("=")[1], install: args.find(a => a.startsWith("com.vcontrolhub.quick-service.install="))?.split("=")[1], ...faults.newContainer });
      cb(null, { stdout: "b".repeat(64) + "\n", stderr: "" });
      return {};
    }
    // Every other verb goes through the async path now; same fake daemon.
    try {
      cb(null, { stdout: dockerSync(args), stderr: "" });
    } catch (error) {
      cb(error as Error);
    }
    return {};
  });
  return { default: { execFileSync, execFile, spawnSync }, execFileSync, execFile, spawnSync };
});

import { resetQuickServiceProcessStateForTests, startService, syncServiceStatus, updateService } from "../service";
import { containerHealthGate } from "../docker-cli";
import { asRead } from "@/test/helpers/as-read";

const serviceRow = {
  containerId: "a".repeat(64),
  id: "svc-1",
  slug: "demo",
  name: "Demo",
  category: "other",
  icon: "pkg",
  description: "Demo",
  image: "example/demo:latest",
  port: 18080,
  path: "/",
  envJson: "{}",
  volumesJson: "[]",
  internalPort: 8080,
  extraPortsJson: "[]",
  command: null,
  status: "running",
  instanceKey: "hub-host",
  serverId: null,
};

function oldContainerIsBackAndRunning() {
  expect([...docker.keys()]).toEqual(["qs-demo"]);
  expect(docker.get("qs-demo")).toMatchObject({ id: "a".repeat(64), state: "running" });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetQuickServiceProcessStateForTests();
  containerHealthGate.settleMs = 0;
  containerHealthGate.pollMs = 0;
  containerHealthGate.timeoutMs = 0;
  docker.clear();
  docker.set("qs-demo", { id: "a".repeat(64), image: "old", state: "running", health: "", restarts: 0 });
  faults.inspectError = "";
  faults.renameError = "";
  faults.startError = "";
  faults.startLeaves = "running";
  faults.newContainer = { state: "running", health: "", restarts: 0 };
  prismaMock.quickService.findUnique.mockResolvedValue({ ...serviceRow });
  prismaMock.quickService.update.mockResolvedValue({});
});

describe("quick-service update keeps the previous container on failure", () => {
  const install = "00000000-0000-4000-8000-000000000002";
  function interrupted(phase: string, previousState: string) {
    const original = docker.get("qs-demo")!;
    original.state = "exited";
    docker.set(`qs-demo__prev_${install}`, original);
    docker.set("qs-demo", { ...original, id: "b".repeat(64), image: "replacement", state: "running", instance: serviceRow.id, install });
    prismaMock.quickService.findUnique.mockResolvedValue({ ...serviceRow, status: "installing", error: `replacement:v2:${phase}:${install}:${original.id}:${previousState}` });
  }
  it.each(["running", "stopped"])("rolls back an unaccepted healthy replacement to its %s original", async state => {
    interrupted("replacing", state);
    await expect(syncServiceStatus("demo")).resolves.toBe(state);
    expect([...docker.keys()]).toEqual(["qs-demo"]);
    expect(docker.get("qs-demo")).toMatchObject({ id: serviceRow.containerId, state: state === "running" ? "running" : "exited" });
  });
  it("preserves the journal when restart does not stick, then retries after the rename", async () => {
    interrupted("replacing", "running");
    faults.startLeaves = "exited";
    await expect(syncServiceStatus("demo")).rejects.toMatchObject({ status: 409 });
    expect(prismaMock.quickService.update).not.toHaveBeenCalled();
    faults.startLeaves = "running";
    await expect(syncServiceStatus("demo")).resolves.toBe("running");
    oldContainerIsBackAndRunning();
  });
  it("removes the backup of an accepted replacement", async () => {
    interrupted("accepted", "running");
    await expect(syncServiceStatus("demo")).resolves.toBe("running");
    expect([...docker.keys()]).toEqual(["qs-demo"]);
    expect(docker.get("qs-demo")?.id).toBe("b".repeat(64));
  });
  it("recovers a preserved original by identity when nothing exists under the canonical name", async () => {
    const install = "00000000-0000-4000-8000-000000000002", backup = `qs-demo__prev_${install}`;
    docker.set(backup, docker.get("qs-demo")!);
    docker.delete("qs-demo");
    prismaMock.quickService.findUnique.mockResolvedValue({ ...serviceRow, status: "installing", error: `replacement:v2:preserving:${install}:${serviceRow.containerId}:running` });
    await expect(syncServiceStatus("demo")).resolves.toBe("running");
    oldContainerIsBackAndRunning();
    expect(prismaMock.quickService.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ containerId: null }) }));
  });
  it("preserves a same-name container without our instance identity", async () => {
    docker.get("qs-demo")!.managed = false;
    await expect(updateService("demo")).rejects.toMatchObject({ status: 409 });
    oldContainerIsBackAndRunning();
  });
  it("refuses a container with copied instance labels and a different recorded id", async () => {
    const foreign = docker.get("qs-demo")!;
    foreign.instance = serviceRow.id;
    foreign.id = "f".repeat(64);
    await expect(updateService("demo")).rejects.toMatchObject({ status: 409 });
    expect(docker.get("qs-demo")).toBe(foreign);
    expect(foreign.state).toBe("running");
  });

  it.each(["start", "update"] as const)("keeps the accepted container eligible for reconciliation after %s", async action => {
    if (action === "start") docker.clear();
    prismaMock.quickService.update.mockImplementation(async ({ data }) => {
      if (data.status === "running") throw new Error("database connection lost");
      return data;
    });
    const operation = action === "start" ? startService : updateService;
    await expect(operation("demo")).rejects.toMatchObject({ containerId: "b".repeat(64) });
    expect(docker.get("qs-demo")).toMatchObject({ state: "running", id: "b".repeat(64) });
    expect(prismaMock.quickService.update).toHaveBeenLastCalledWith(expect.objectContaining({
      data: { status: "installing", containerId: "b".repeat(64) },
    }));
  });

  it("replaces the container when the new one is up", async () => {
    await expect(updateService("demo")).resolves.toMatchObject({ status: "running" });
    expect([...docker.keys()]).toEqual(["qs-demo"]);
    expect(docker.get("qs-demo")).toMatchObject({ id: "b".repeat(64), state: "running" });
  });

  it("rolls back when the new container exits right after start", async () => {
    faults.newContainer = { state: "exited", health: "", restarts: 0 };
    await expect(asRead(updateService("demo"))).rejects.toThrow(/启动后状态为 exited/);
    oldContainerIsBackAndRunning();
  });

  it("rolls back when the new container's healthcheck is unhealthy", async () => {
    faults.newContainer = { state: "running", health: "unhealthy", restarts: 0 };
    await expect(asRead(updateService("demo"))).rejects.toThrow(/unhealthy/);
    oldContainerIsBackAndRunning();
  });

  it("rolls back when the new container is crash-looping", async () => {
    faults.newContainer = { state: "running", health: "", restarts: 2 };
    await expect(asRead(updateService("demo"))).rejects.toThrow(/启动后立即重启了 2 次/);
    oldContainerIsBackAndRunning();
  });

  it("changes nothing when docker inspect fails for a reason other than 'no such container'", async () => {
    faults.inspectError = "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?";
    await expect(updateService("demo")).rejects.toThrow(/Cannot connect/);
    oldContainerIsBackAndRunning();
  });

  it("does not delete the current container when it cannot be renamed aside", async () => {
    faults.renameError = "Error response from daemon: Error when allocating new name: permission denied";
    await expect(asRead(updateService("demo"))).rejects.toThrow(/无法保留当前容器用于回滚/);
    oldContainerIsBackAndRunning();
  });
});

describe("quick-service start only re-creates a container that is really gone", () => {
  it("does not recreate a started container when recording the new status fails", async () => {
    docker.get("qs-demo")!.state = "exited";
    prismaMock.quickService.update.mockRejectedValueOnce(new Error("database connection lost"));
    await expect(startService("demo")).rejects.toThrow(/database connection lost/);
    oldContainerIsBackAndRunning();
  });

  it("does not recreate a container that exists but fails to start", async () => {
    docker.get("qs-demo")!.state = "exited";
    faults.startError = "Error response from daemon: driver failed programming external connectivity: port is already allocated";
    await expect(startService("demo")).rejects.toThrow(/port is already allocated/);
    expect(docker.get("qs-demo")).toMatchObject({ id: "a".repeat(64), state: "exited" });
    expect([...docker.keys()]).toEqual(["qs-demo"]);
  });

  it("reports a started container that exits at once as failed, not running", async () => {
    // `docker start` succeeds for a container whose process dies right away.
    docker.get("qs-demo")!.state = "exited";
    faults.startLeaves = "exited";
    await expect(startService("demo")).rejects.toThrow(/exited/);
    expect(prismaMock.quickService.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "running" }) }));
    expect(prismaMock.quickService.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "error" }) }));
  });

  it("re-creates the container when Docker says it does not exist", async () => {
    docker.clear();
    await expect(startService("demo")).resolves.toBeUndefined();
    expect(docker.get("qs-demo")).toMatchObject({ id: "b".repeat(64), state: "running" });
  });
});
