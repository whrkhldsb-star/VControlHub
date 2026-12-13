import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { dockerRequestMock, execRemoteMock, buildSshMock, prismaMock, runFileImpl } = vi.hoisted(() => ({
  dockerRequestMock: vi.fn(),
  execRemoteMock: vi.fn(),
  buildSshMock: vi.fn(),
  runFileImpl: vi.fn(),
  prismaMock: {
    server: {
      findUnique: vi.fn(),
    },
  },
}));

vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));

vi.mock("@/lib/docker/engine-client", async () => {
  const actual = await vi.importActual<typeof import("../engine-client")>("../engine-client");
  return {
    ...actual,
    dockerRequest: dockerRequestMock,
  };
});

vi.mock("@/lib/ssh/client", () => ({
  execRemoteCommand: execRemoteMock,
  buildSshParamsFromServer: buildSshMock,
}));

vi.mock("@/lib/db", () => ({ prisma: prismaMock }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  // Callback-style execFile so real util.promisify works in compose-projects.
  const execFile = (
    file: string,
    args?: string[] | object,
    options?: object | ((err: Error | null, stdout: string, stderr: string) => void),
    callback?: (err: Error | null, stdout: string, stderr: string) => void,
  ) => {
    let argv: string[] = [];
    let cb: ((err: Error | null, stdout: string, stderr: string) => void) | undefined = callback;
    if (Array.isArray(args)) {
      argv = args;
      if (typeof options === "function") cb = options as (err: Error | null, stdout: string, stderr: string) => void;
    }
    const promise = Promise.resolve().then(() => runFileImpl(file, argv));
    if (typeof cb === "function") {
      promise.then(
        (result: { stdout?: string; stderr?: string }) => {
          cb?.(null, String(result?.stdout ?? ""), String(result?.stderr ?? ""));
        },
        (err: Error) => {
          cb?.(err, "", "");
        },
      );
      return undefined;
    }
    return promise;
  };
  return {
    ...actual,
    execFile,
    default: {
      ...actual,
      execFile,
    },
  };
});

import {
  assertValidComposeProjectName,
  groupComposeProjects,
  isComposeCliMissingError,
  isComposeConfigMissingError,
  listComposeProjects,
  runComposeProjectAction,
} from "../compose-projects";

function container(partial: {
  id: string;
  project: string;
  service?: string;
  state?: string;
  workingDir?: string;
  configFiles?: string;
}) {
  return {
    Id: partial.id,
    Names: [`/${partial.project}-${partial.service ?? "web"}-1`],
    State: partial.state ?? "running",
    Status: partial.state === "exited" ? "Exited" : "Up 1 minute",
    Image: "nginx:latest",
    Labels: {
      "com.docker.compose.project": partial.project,
      "com.docker.compose.service": partial.service ?? "web",
      ...(partial.workingDir
        ? { "com.docker.compose.project.working_dir": partial.workingDir }
        : {}),
      ...(partial.configFiles
        ? { "com.docker.compose.project.config_files": partial.configFiles }
        : {}),
    },
  };
}

const hubScope = {
  scope: "hub-host" as const,
  socketPath: "/var/run/docker.sock",
  warning: "local",
};

describe("compose project helpers", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    buildSshMock.mockResolvedValue({ host: "1.2.3.4", port: 22, username: "root" });
  });

  it("validates project names", () => {
    expect(assertValidComposeProjectName("site")).toBe("site");
    expect(() => assertValidComposeProjectName("../evil")).toThrow(/Invalid compose project/);
    expect(() => assertValidComposeProjectName("has space")).toThrow(/Invalid compose project/);
  });

  it("groups containers by compose project label", () => {
    const projects = groupComposeProjects([
      container({ id: "a", project: "site", service: "web" }),
      container({ id: "b", project: "site", service: "db", state: "exited" }),
      container({ id: "c", project: "blog", service: "app" }),
      {
        Id: "loose",
        Names: ["/orphan"],
        State: "running",
        Status: "Up",
        Image: "busybox",
        Labels: {},
      },
    ]);
    expect(projects).toHaveLength(2);
    expect(projects[0]?.project).toBe("blog");
    expect(projects[1]?.project).toBe("site");
    expect(projects[1]?.containerCount).toBe(2);
    expect(projects[1]?.runningCount).toBe(1);
    expect(projects[1]?.services).toEqual(["db", "web"]);
  });

  it("lists compose projects via engine API", async () => {
    dockerRequestMock.mockResolvedValueOnce({
      result: {
        ok: true,
        status: 200,
        data: [container({ id: "a", project: "site" })],
      },
      scope: hubScope,
    });

    const listed = await listComposeProjects();
    expect(listed.projects).toHaveLength(1);
    expect(listed.projects[0]?.project).toBe("site");
    expect(listed.dockerAvailable).toBe(true);
  });

  it("runs compose up via local docker compose CLI", async () => {
    dockerRequestMock
      .mockResolvedValueOnce({
        result: {
          ok: true,
          status: 200,
          data: [
            container({
              id: "a",
              project: "site",
              workingDir: "/opt/site",
              configFiles: "/opt/site/compose.yml",
            }),
          ],
        },
        scope: hubScope,
      })
      .mockResolvedValueOnce({
        result: {
          ok: true,
          status: 200,
          data: [container({ id: "a", project: "site", state: "running" })],
        },
        scope: hubScope,
      });

    runFileImpl.mockResolvedValue({ stdout: "Creating site-web-1", stderr: "" });

    const result = await runComposeProjectAction({ project: "site", action: "up" });
    expect(result.mode).toBe("compose-cli");
    expect(result.action).toBe("up");
    expect(result.project).toBe("site");
    expect(runFileImpl).toHaveBeenCalled();
    const call = runFileImpl.mock.calls[0];
    expect(call?.[0]).toBe("docker");
    expect(call?.[1]).toEqual(
      expect.arrayContaining(["compose", "-p", "site", "up", "-d", "--remove-orphans"]),
    );
  });

  it("falls back to Engine API start when compose CLI is missing", async () => {
    dockerRequestMock
      // initial label list in runComposeProjectAction
      .mockResolvedValueOnce({
        result: {
          ok: true,
          status: 200,
          data: [container({ id: "abc123", project: "site", configFiles: "/srv/site/compose.yaml", state: "exited" })],
        },
        scope: hubScope,
      })
      // list inside engineActionOnProjectContainers
      .mockResolvedValueOnce({
        result: {
          ok: true,
          status: 200,
          data: [container({ id: "abc123", project: "site", configFiles: "/srv/site/compose.yaml", state: "exited" })],
        },
        scope: hubScope,
      })
      // start container
      .mockResolvedValueOnce({
        result: { ok: true, status: 204, data: null },
        scope: hubScope,
      })
      // after list inside engineAction
      .mockResolvedValueOnce({
        result: {
          ok: true,
          status: 200,
          data: [container({ id: "abc123", project: "site", configFiles: "/srv/site/compose.yaml", state: "running" })],
        },
        scope: hubScope,
      });

    runFileImpl.mockRejectedValue(
      Object.assign(new Error("not found"), {
        code: 1,
        stdout: "",
        stderr: "docker: unknown command: docker compose\nunknown shorthand flag: 'p' in -p",
      }),
    );

    const result = await runComposeProjectAction({ project: "site", action: "start" });
    expect(result.mode).toBe("engine-fallback");
    expect(result.containers?.[0]?.state).toBe("running");
  });

  it("falls back to the Engine API when there is no docker CLI at all", async () => {
    // Only Engine access, no docker binary: the ENOENT was thrown past the
    // fallback that a missing Compose plugin already reached.
    const listed = (state: string) => ({ result: { ok: true, status: 200, data: [container({ id: "abc123", project: "site", configFiles: "/srv/site/compose.yaml", state })] }, scope: hubScope });
    dockerRequestMock
      .mockResolvedValueOnce(listed("exited"))
      .mockResolvedValueOnce(listed("exited"))
      .mockResolvedValueOnce({ result: { ok: true, status: 204, data: null }, scope: hubScope })
      .mockResolvedValueOnce(listed("running"));
    runFileImpl.mockRejectedValue(Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" }));

    const result = await runComposeProjectAction({ project: "site", action: "start" });
    expect(result.mode).toBe("engine-fallback");
    expect(result.containers?.[0]?.state).toBe("running");
  });

  it("falls back to Engine API remove with DELETE method", async () => {
    const listed = {
      result: {
        ok: true,
        status: 200,
        data: [container({ id: "abc123", project: "site", configFiles: "/srv/site/compose.yaml", state: "running" })],
      },
      scope: hubScope,
    };
    const listedStopped = {
      result: {
        ok: true,
        status: 200,
        data: [container({ id: "abc123", project: "site", configFiles: "/srv/site/compose.yaml", state: "exited" })],
      },
      scope: hubScope,
    };
    const listedEmpty = {
      result: { ok: true, status: 200, data: [] },
      scope: hubScope,
    };
    dockerRequestMock
      // initial project list in runComposeProjectAction
      .mockResolvedValueOnce(listed)
      // stop: list inside engineAction
      .mockResolvedValueOnce(listed)
      // stop POST
      .mockResolvedValueOnce({ result: { ok: true, status: 204, data: null }, scope: hubScope })
      // stop after-list
      .mockResolvedValueOnce(listedStopped)
      // remove: list inside engineAction
      .mockResolvedValueOnce(listedStopped)
      // remove DELETE
      .mockResolvedValueOnce({ result: { ok: true, status: 204, data: null }, scope: hubScope })
      // remove after-list
      .mockResolvedValueOnce(listedEmpty);

    runFileImpl.mockRejectedValue(
      Object.assign(new Error("not found"), {
        code: 1,
        stdout: "",
        stderr: "docker: unknown command: docker compose\nunknown shorthand flag: 'p' in -p",
      }),
    );

    await runComposeProjectAction({ project: "site", action: "down" });
    const removeCall = dockerRequestMock.mock.calls.find(
      (c) => typeof c[0] === "string" && String(c[0]).includes("force=true"),
    );
    expect(removeCall).toBeTruthy();
    expect(removeCall?.[1]).toEqual(expect.objectContaining({ method: "DELETE" }));
  });

  it("merges the engine fallback into one bulk docker CLI command when it succeeds", async () => {
    dockerRequestMock
      // initial label list in runComposeProjectAction
      .mockResolvedValueOnce({
        result: {
          ok: true,
          status: 200,
          data: [
            container({ id: "abc123", project: "site", configFiles: "/srv/site/compose.yaml", state: "exited" }),
            container({ id: "def456", project: "site", configFiles: "/srv/site/compose.yaml", state: "exited" }),
          ],
        },
        scope: hubScope,
      })
      // list inside engineActionOnProjectContainers
      .mockResolvedValueOnce({
        result: {
          ok: true,
          status: 200,
          data: [
            container({ id: "abc123", project: "site", configFiles: "/srv/site/compose.yaml", state: "exited" }),
            container({ id: "def456", project: "site", configFiles: "/srv/site/compose.yaml", state: "exited" }),
          ],
        },
        scope: hubScope,
      })
      // after list inside engineAction
      .mockResolvedValueOnce({
        result: {
          ok: true,
          status: 200,
          data: [
            container({ id: "abc123", project: "site", configFiles: "/srv/site/compose.yaml", state: "running" }),
            container({ id: "def456", project: "site", configFiles: "/srv/site/compose.yaml", state: "running" }),
          ],
        },
        scope: hubScope,
      });

    runFileImpl.mockImplementation(async (file: string, argv: string[]) => {
      // Neither way of running Compose is installed: the standalone binary is tried after the plugin.
      if (file === "docker-compose") throw Object.assign(new Error("spawn docker-compose ENOENT"), { code: "ENOENT" });
      if (argv.includes("compose")) {
        // compose CLI missing → engine fallback path
        throw Object.assign(new Error("not found"), {
          code: 1,
          stdout: "",
          stderr: "docker: unknown command: docker compose\nunknown shorthand flag: 'p' in -p",
        });
      }
      // Bulk lifecycle command succeeds (docker start abc123 def456).
      return { stdout: "", stderr: "" };
    });

    const result = await runComposeProjectAction({ project: "site", action: "start" });
    expect(result.mode).toBe("engine-fallback");
    expect(result.containers).toHaveLength(2);

    // runLocalCommand passes argv.slice(1) to execFile, so the bulk call is
    // recorded as ("docker", ["start", "abc123", "def456"]).
    const bulkCall = runFileImpl.mock.calls.find(
      ([, argv]) => (argv as string[])[0] === "start",
    );
    expect(bulkCall).toBeTruthy();
    expect(bulkCall?.[1]).toEqual(["start", "abc123", "def456"]);
    // No per-container Engine requests were issued alongside the bulk command.
    const engineStartCalls = dockerRequestMock.mock.calls.filter(
      ([path]) => typeof path === "string" && String(path).includes("/start"),
    );
    expect(engineStartCalls).toHaveLength(0);
  });

  it("falls back per-container through the Engine API when the bulk CLI command fails", async () => {
    dockerRequestMock
      // initial label list
      .mockResolvedValueOnce({
        result: {
          ok: true,
          status: 200,
          data: [container({ id: "abc123", project: "site", configFiles: "/srv/site/compose.yaml", state: "exited" })],
        },
        scope: hubScope,
      })
      // list inside engineAction
      .mockResolvedValueOnce({
        result: {
          ok: true,
          status: 200,
          data: [container({ id: "abc123", project: "site", configFiles: "/srv/site/compose.yaml", state: "exited" })],
        },
        scope: hubScope,
      })
      // per-container start
      .mockResolvedValueOnce({
        result: { ok: true, status: 204, data: null },
        scope: hubScope,
      })
      // after list
      .mockResolvedValueOnce({
        result: {
          ok: true,
          status: 200,
          data: [container({ id: "abc123", project: "site", configFiles: "/srv/site/compose.yaml", state: "running" })],
        },
        scope: hubScope,
      });

    runFileImpl.mockImplementation(async (file: string, argv: string[]) => {
      // Neither way of running Compose is installed: the standalone binary is tried after the plugin.
      if (file === "docker-compose") throw Object.assign(new Error("spawn docker-compose ENOENT"), { code: "ENOENT" });
      // Every CLI attempt fails: compose missing AND the bulk start errors.
      throw Object.assign(new Error("daemon busy"), {
        code: 1,
        stdout: "",
        stderr: argv.includes("compose")
          ? "docker: unknown command: docker compose\nunknown shorthand flag: 'p' in -p"
          : "Error response from daemon",
      });
    });

    const result = await runComposeProjectAction({ project: "site", action: "start" });
    expect(result.mode).toBe("engine-fallback");
    expect(result.containers?.[0]?.state).toBe("running");
    const engineStartCalls = dockerRequestMock.mock.calls.filter(
      ([path]) => typeof path === "string" && String(path).includes("/start"),
    );
    expect(engineStartCalls).toHaveLength(1);
  });

  it("submits each restart once when one container's result is unknown", async () => {
    const rows = ["first", "second"].map(id => container({ id, project: "site", configFiles: "/srv/site/compose.yaml", state: "running" }));
    const list = { result: { ok: true, status: 200, data: rows }, scope: hubScope };
    dockerRequestMock.mockResolvedValueOnce(list)
      .mockResolvedValueOnce({ result: { ok: true, status: 204, data: null }, scope: hubScope })
      .mockRejectedValueOnce(new Error("reply lost"));
    runFileImpl.mockRejectedValue(Object.assign(new Error("compose unavailable"), { code: 1, stderr: "no configuration file" }));
    await expect(runComposeProjectAction({ project: "site", action: "restart" })).rejects.toThrow();
    expect(runFileImpl).not.toHaveBeenCalled();
    expect(dockerRequestMock.mock.calls.map(([path]) => path).filter(path => String(path).endsWith("/restart")))
      .toEqual(["/containers/first/restart", "/containers/second/restart"]);
  });

  it("does not fall back when compose fails with a business error containing 'not found'", async () => {
    dockerRequestMock.mockResolvedValueOnce({
      result: {
        ok: true,
        status: 200,
        data: [container({ id: "abc123", project: "site", configFiles: "/srv/site/compose.yaml", state: "exited" })],
      },
      scope: hubScope,
    });

    runFileImpl.mockRejectedValue(
      Object.assign(new Error("compose failed"), {
        code: 1,
        stdout: "",
        stderr: "Error response from daemon: network site_default not found",
      }),
    );

    await expect(runComposeProjectAction({ project: "site", action: "up" })).rejects.toThrow(
      /network site_default not found/i,
    );
    // Must not attempt Engine start/stop after a real compose failure
    expect(dockerRequestMock).toHaveBeenCalledTimes(1);
  });

  it("refuses up when labels do not identify a configuration", async () => {
    dockerRequestMock.mockResolvedValueOnce({ result: { ok: true, status: 200, data: [container({ id: "site1", project: "site" })] }, scope: hubScope });
    await expect(runComposeProjectAction({ project: "site", action: "up" })).rejects.toThrow();
    expect(runFileImpl).not.toHaveBeenCalled();
  });

  it.each(["up", "down"] as const)("refuses %s requiring configuration when the labeled file is unavailable", async action => {
    const data = [container({ id: "site1", project: "site", configFiles: "/srv/site/compose.yaml" })];
    dockerRequestMock.mockResolvedValueOnce({ result: { ok: true, status: 200, data }, scope: hubScope });
    runFileImpl.mockRejectedValue(Object.assign(new Error("no configuration file provided"), { code: 1 }));

    await expect(runComposeProjectAction({ project: "site", action, removeVolumes: action === "down" })).rejects.toThrow();
    expect(dockerRequestMock).toHaveBeenCalledTimes(1);
    expect(runFileImpl).toHaveBeenCalledTimes(1);
  });

  it("does not report engine-fallback success when Docker socket is unavailable", async () => {
    dockerRequestMock.mockResolvedValueOnce({
      result: {
        ok: true,
        status: 200,
        data: [],
        dockerAvailable: false,
        message: "Docker is not installed or Docker socket is unavailable",
      },
      scope: hubScope,
    });

    await expect(runComposeProjectAction({ project: "site", action: "start" })).rejects.toThrow(
      /Docker is not installed or Docker socket is unavailable/i,
    );
    // Fail before CLI or Engine mutation when socket is missing
    expect(runFileImpl).not.toHaveBeenCalled();
    expect(dockerRequestMock).toHaveBeenCalledTimes(1);
  });
});

describe("S5-P1-4 · VControlHub's own Compose project on the hub host", () => {
  const SELF = "0123456789ab" + "c".repeat(52);
  const own = [
    { ...container({ id: SELF, project: "vcontrolhub", service: "app" }) },
    { ...container({ id: "db" + "0".repeat(62), project: "vcontrolhub", service: "postgres" }) },
    { ...container({ id: "aa" + "1".repeat(62), project: "shop", service: "web" }) },
  ];
  const listing = { result: { ok: true, status: 200, data: own }, scope: hubScope };
  const previousHostname = process.env.HOSTNAME;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.HOSTNAME = "0123456789ab";
    dockerRequestMock.mockResolvedValue(listing);
  });
  afterEach(() => {
    if (previousHostname === undefined) delete process.env.HOSTNAME;
    else process.env.HOSTNAME = previousHostname;
  });

  it.each(["stop", "down"] as const)("refuses %s outright: it would end the console this request came through", async (action) => {
    const refusal = await runComposeProjectAction({ project: "vcontrolhub", action, confirmSelfTarget: true }).catch((error: unknown) => error);
    expect(refusal).toMatchObject({ name: "ControlPlaneTargetError", status: 409, requiresConfirmation: false });
    // Only the listing was read: no container was touched and no compose command ran.
    expect(dockerRequestMock.mock.calls.map(([path]) => path)).toEqual(["/containers/json?all=true"]);
    expect(runFileImpl).not.toHaveBeenCalled();
  });

  it.each(["restart", "up"] as const)("needs the typed confirmation for %s", async (action) => {
    const refusal = await runComposeProjectAction({ project: "vcontrolhub", action }).catch((error: unknown) => error);
    expect(refusal).toMatchObject({ name: "ControlPlaneTargetError", requiresConfirmation: true });
    expect(dockerRequestMock.mock.calls.map(([path]) => path)).toEqual(["/containers/json?all=true"]);
  });

  it("restarts it once confirmed and marks the result for the audit trail", async () => {
    dockerRequestMock.mockReset();
    dockerRequestMock.mockResolvedValueOnce(listing)
      .mockResolvedValueOnce({ result: { ok: true, status: 204, data: null }, scope: hubScope })
      .mockResolvedValueOnce({ result: { ok: true, status: 204, data: null }, scope: hubScope })
      .mockResolvedValueOnce(listing);
    const result = await runComposeProjectAction({ project: "vcontrolhub", action: "restart", confirmSelfTarget: true });
    expect(result).toMatchObject({ project: "vcontrolhub", action: "restart", selfTarget: true });
    expect(dockerRequestMock.mock.calls.map(([path]) => path).filter((path) => String(path).endsWith("/restart"))).toHaveLength(2);
  });

  it("leaves the other projects of the hub host as they were", async () => {
    dockerRequestMock.mockReset();
    dockerRequestMock.mockResolvedValueOnce(listing)
      .mockResolvedValueOnce({ result: { ok: true, status: 204, data: null }, scope: hubScope })
      .mockResolvedValueOnce(listing);
    const other = await runComposeProjectAction({ project: "shop", action: "restart" });
    expect(other).toMatchObject({ project: "shop", action: "restart" });
    expect(other).not.toHaveProperty("selfTarget");
  });
});

describe("compose CLI fallback classification", () => {
  const isComposeCliFallbackError = (combinedLower: string) =>
    isComposeCliMissingError(combinedLower) || isComposeConfigMissingError(combinedLower);

  it("matches missing compose plugin / unknown command", () => {
    expect(
      isComposeCliFallbackError("docker: 'compose' is not a docker command"),
    ).toBe(true);
    expect(
      isComposeCliFallbackError("docker: unknown command: docker compose\nunknown shorthand flag: 'p' in -p"),
    ).toBe(true);
    expect(isComposeCliFallbackError("docker cli not found")).toBe(true);
    expect(isComposeCliFallbackError("no configuration file provided")).toBe(true);
  });

  it("rejects ordinary compose business errors that mention not found / no such file", () => {
    expect(isComposeCliFallbackError("network site_default not found")).toBe(false);
    expect(isComposeCliFallbackError("pull access denied for foo, repository does not exist")).toBe(
      false,
    );
    expect(isComposeCliFallbackError("no such file or directory: ./missing.yml")).toBe(false);
    expect(isComposeCliFallbackError("error while interpolating services.web.image: required variable FOO is missing")).toBe(
      false,
    );
  });
});
