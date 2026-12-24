import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dockerEngineSocketPath } from "@/lib/runtime/platform-paths";

const { mocks, httpRequestMock, loggerMock } = vi.hoisted(() => ({
  mocks: {
    requireApiPermission: vi.fn(),
    auditUserAction: vi.fn(),
    assertServerTeamAccess: vi.fn(),
  },
  httpRequestMock: vi.fn(),
  loggerMock: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: mocks.requireApiPermission,
}));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.auditUserAction }));
vi.mock("@/lib/server/team-access", () => ({
  assertServerTeamAccess: mocks.assertServerTeamAccess,
}));
vi.mock("@/lib/logging", () => ({ createLogger: () => loggerMock }));
vi.mock("node:http", () => ({ default: { request: httpRequestMock } }));

const route = await import("../route");
const engine = await import("@/lib/docker/engine-client");

/**
 * The hub-host pre-flight: stop, restart and remove list the daemon's containers first, to recognise
 * VControlHub's own. Queue its answer before the action's.
 */
function engineListsContainers(containers: unknown[] = []) {
  httpRequestMock.mockImplementationOnce((_options, callback) => {
    const handlers: Record<string, (chunk?: Buffer) => void> = {};
    callback({ statusCode: 200, on: vi.fn((event: string, handler: (chunk?: Buffer) => void) => { handlers[event] = handler; }) });
    handlers.data?.(Buffer.from(JSON.stringify(containers)));
    handlers.end?.();
    return { on: vi.fn(), write: vi.fn(), end: vi.fn(), destroy: vi.fn() };
  });
}

/** A container of somebody's on the hub host: stop, restart and remove only act on what the daemon's list holds. */
const APP_ID = "f".repeat(64);
const APP = { Id: APP_ID, Names: ["/app_1"], State: "running", Labels: {} };

// Requests without a serverId are served by the hub host's own daemon — shared
// platform infrastructure — so the default fixture is a platform manager.
const session = {
  userId: "u1",
  username: "alice",
  roles: ["admin"],
  permissions: ["docker:manage", "team:manage"],
  currentTeamId: "team-a",
};

const tenantSession = {
  userId: "u2",
  username: "bob",
  permissions: ["docker:manage"],
  currentTeamId: "team-a",
};

describe("/api/docker/containers audit coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiPermission.mockResolvedValue({ session });
    mocks.assertServerTeamAccess.mockResolvedValue({
      ok: true as const,
      server: { id: "srv-foreign", teamId: "team-a" },
    });
  });

  it("403s a hub-host container list from a tenant-level operator", async () => {
    mocks.requireApiPermission.mockResolvedValue({ session: tenantSession });

    const response = await route.GET(new NextRequest("http://local/api/docker/containers"));

    expect(response.status).toBe(403);
    expect(httpRequestMock).not.toHaveBeenCalled();
  });

  it("403s a hub-host container removal from a tenant-level operator", async () => {
    mocks.requireApiPermission.mockResolvedValue({ session: tenantSession });

    const response = await route.POST(
      new NextRequest("http://local/api/docker/containers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "abc123def456", action: "remove" }),
      }),
    );

    expect(response.status).toBe(403);
    expect(httpRequestMock).not.toHaveBeenCalled();
    expect(mocks.auditUserAction).not.toHaveBeenCalled();
  });

  it("returns an empty unavailable list without error logging when the Docker socket is missing", async () => {
    httpRequestMock.mockImplementationOnce((_options, _callback) => {
      const requestHandlers: Record<string, (error?: Error) => void> = {};
      const req = {
        on: vi.fn((event: string, handler: (error?: Error) => void) => {
          requestHandlers[event] = handler;
          return req;
        }),
        write: vi.fn(),
        end: vi.fn(() => {
          const error = Object.assign(
            new Error("connect ENOENT /var/run/docker.sock"),
            { code: "ENOENT" },
          );
          requestHandlers.error?.(error);
        }),
        destroy: vi.fn(),
      };
      return req;
    });

    const response = await route.GET(
      new NextRequest("http://local/api/docker/containers"),
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(mocks.requireApiPermission).toHaveBeenCalledWith("docker:manage");
    expect(body).toEqual({
      ok: true,
      status: 200,
      data: [],
      dockerAvailable: false,
      dockerIssue: "daemon",
      message: "Cannot reach the Docker engine",
      // The start instructions depend on the control plane's operating system.
      installHint: expect.any(String),
      dockerScope: {
        scope: "hub-host",
        socketPath: dockerEngineSocketPath(),
        warning: expect.stringContaining("choose a server as the Docker target"),
      },
    });
    expect(loggerMock.error).not.toHaveBeenCalled();
    expect(loggerMock.warn).toHaveBeenCalledWith(
      "Docker socket unavailable",
      expect.any(Error),
      expect.objectContaining({
        apiPath: "/containers/json?all=true",
        method: "GET",
      }),
    );
  });

  it("audits container lifecycle actions without leaking logs or commands", async () => {
    engineListsContainers([APP]);
    httpRequestMock.mockImplementationOnce((_options, callback) => {
      const responseHandlers: Record<string, (chunk?: Buffer) => void> = {};
      const response = {
        statusCode: 204,
        on: vi.fn((event: string, handler: (chunk?: Buffer) => void) => {
          responseHandlers[event] = handler;
        }),
      };
      callback(response);
      responseHandlers.end?.();
      return {
        on: vi.fn(),
        write: vi.fn(),
        end: vi.fn(),
        destroy: vi.fn(),
      };
    });

    const response = await route.POST(
      new NextRequest("http://local/api/docker/containers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "app_1", action: "remove" }),
      }),
    );

    expect(response.status).not.toBe(401);
    expect(mocks.requireApiPermission).toHaveBeenCalledWith("docker:manage");
    expect(httpRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({
        // The engine is asked about the full id of the container the list resolved the name to.
        path: `/containers/${APP_ID}?force=true`,
        method: "DELETE",
      }),
      expect.any(Function),
    );
    expect(mocks.auditUserAction).toHaveBeenCalledWith(
      "u1",
      "docker.container.remove",
      {
        containerId: "app_1",
        // The name comes from the daemon's list (read for self-protection): no second request for one.
        containerName: "app_1",
        serverId: "hub-host",
        status: 204,
        ok: true,
      },
      "WARNING",
      null,
    );
    expect(JSON.stringify(mocks.auditUserAction.mock.calls)).not.toContain(
      "/containers/app_1/logs",
    );
  });

  it("reports Docker's 304 (already started / already stopped) as success instead of a 500", async () => {
    // NextResponse.json cannot take a 304: the TypeError became "Docker operation failed" for an idempotent no-op.
    httpRequestMock.mockImplementationOnce((_options, callback) => {
      const responseHandlers: Record<string, (chunk?: Buffer) => void> = {};
      const response = {
        statusCode: 304,
        on: vi.fn((event: string, handler: (chunk?: Buffer) => void) => {
          responseHandlers[event] = handler;
        }),
      };
      callback(response);
      responseHandlers.end?.();
      return { on: vi.fn(), write: vi.fn(), end: vi.fn(), destroy: vi.fn() };
    });

    const response = await route.POST(
      new NextRequest("http://local/api/docker/containers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "app_1", action: "start" }),
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, unchanged: true });
  });

  it("answers 502 when the engine's status cannot be read, instead of failing on it", async () => {
    // A failed result with no usable status was passed to NextResponse.json as the status: a RangeError, shown as a 500.
    engineListsContainers([APP]);
    httpRequestMock.mockImplementationOnce((_options, callback) => {
      const responseHandlers: Record<string, (chunk?: Buffer) => void> = {};
      const response = {
        statusCode: Number.NaN,
        on: vi.fn((event: string, handler: (chunk?: Buffer) => void) => {
          responseHandlers[event] = handler;
        }),
      };
      callback(response);
      responseHandlers.end?.();
      return { on: vi.fn(), write: vi.fn(), end: vi.fn(), destroy: vi.fn() };
    });

    const response = await route.POST(
      new NextRequest("http://local/api/docker/containers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "app_1", action: "stop" }),
      }),
    );

    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ ok: false });
  });

  it.each(["", "&id=app", "&stats=app", "&logs=app"])("preserves an engine failure on container reads (%s)", async (query) => {
    const request = vi.spyOn(engine, "dockerRequest").mockResolvedValueOnce({ scope: engine.remoteVpsDockerScope("srv", "server"), result: { ok: false, status: 404, data: { message: "gone" } } });
    try {
      const response = await route.GET(new NextRequest(`http://local/api/docker/containers?serverId=srv${query}`));
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ ok: false });
    } finally {
      request.mockRestore();
    }
  });

  it("removes entire multiline values from inspect for a connect-only operator", async () => {
    mocks.assertServerTeamAccess.mockResolvedValueOnce({ ok: true, server: { id: "srv", teamId: "team-a" } })
      .mockResolvedValueOnce({ ok: false, response: Response.json({}, { status: 404 }) });
    const request = vi.spyOn(engine, "dockerRequest").mockResolvedValueOnce({
      scope: engine.remoteVpsDockerScope("srv", "server"),
      result: { ok: true, status: 200, data: { Config: { Env: ["KEY=first\nsecond=third", "EMPTY=", "FLAG"] } } },
    });
    try {
      const response = await route.GET(new NextRequest("http://local/api/docker/containers?serverId=srv&id=app"));
      expect(request).toHaveBeenCalledWith("/containers/app/json", expect.objectContaining({ serverId: "srv", expectedTeamId: "team-a" }));
      expect(await response.json()).toMatchObject({ data: { Config: { Env: ["KEY=***", "EMPTY=***", "FLAG"] } } });
    } finally {
      request.mockRestore();
    }
  });

  it("rejects remote serverId outside team scope before touching Docker", async () => {
    const { NextResponse } = await import("next/server");
    mocks.assertServerTeamAccess.mockResolvedValueOnce({
      ok: false as const,
      response: NextResponse.json({ error: "Server not found" }, { status: 404 }),
    });

    const response = await route.GET(
      new NextRequest("http://local/api/docker/containers?serverId=srv-foreign"),
    );
    const body = await response.json();

    expect(response.status).toBe(404);
    expect(body).toMatchObject({ code: "NOT_FOUND", error: expect.any(String) });
    expect(mocks.assertServerTeamAccess).toHaveBeenCalledWith(session, "srv-foreign", "connect");
    expect(httpRequestMock).not.toHaveBeenCalled();
  });

  it("returns 503 on lifecycle when Docker socket is unavailable (no false success)", async () => {
    httpRequestMock.mockImplementationOnce((_options, _callback) => {
      const requestHandlers: Record<string, (error?: Error) => void> = {};
      const req = {
        on: vi.fn((event: string, handler: (error?: Error) => void) => {
          requestHandlers[event] = handler;
          return req;
        }),
        write: vi.fn(),
        end: vi.fn(() => {
          requestHandlers.error?.(
            Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
          );
        }),
        destroy: vi.fn(),
      };
      return req;
    });

    const response = await route.POST(
      new NextRequest("http://local/api/docker/containers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "app_1", action: "start" }),
      }),
    );
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.ok).toBe(false);
    expect(body.dockerAvailable).toBe(false);
    expect(mocks.auditUserAction).toHaveBeenCalledWith(
      "u1",
      "docker.container.start",
      expect.objectContaining({ ok: false, status: 503, dockerAvailable: false }),
      "INFO",
      null,
    );
  });
});

describe("S5-P1-4 · /api/docker/containers protects VControlHub's own containers on the hub host", () => {
  const SELF = "0123456789ab" + "c".repeat(52);
  const DATABASE = "db" + "0".repeat(62);
  const OTHER = "aa" + "1".repeat(62);
  const daemon = [
    { Id: SELF, Names: ["/vcontrolhub-app-1"], State: "running", Labels: { "com.docker.compose.project": "vcontrolhub" } },
    { Id: DATABASE, Names: ["/vcontrolhub-postgres-1"], State: "running", Labels: { "com.docker.compose.project": "vcontrolhub" } },
    { Id: OTHER, Names: ["/shop-web-1"], State: "running", Labels: { "com.docker.compose.project": "shop" } },
  ];
  const previousHostname = process.env.HOSTNAME;
  const act = (body: Record<string, unknown>) => route.POST(new NextRequest("http://local/api/docker/containers", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  const engineAnswers = (statusCode: number) => httpRequestMock.mockImplementationOnce((_options, callback) => {
    const handlers: Record<string, (chunk?: Buffer) => void> = {};
    callback({ statusCode, on: vi.fn((event: string, handler: (chunk?: Buffer) => void) => { handlers[event] = handler; }) });
    handlers.end?.();
    return { on: vi.fn(), write: vi.fn(), end: vi.fn(), destroy: vi.fn() };
  });
  const lifecycleCalls = () => httpRequestMock.mock.calls.map(([options]) => (options as { path: string }).path).filter((path) => path !== "/containers/json?all=true");

  // Lifecycle requests share one budget of five a minute per address: each test starts in a minute of its own.
  let minute = 0;
  beforeEach(() => {
    vi.clearAllMocks();
    httpRequestMock.mockReset();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + ++minute * 120_000);
    process.env.HOSTNAME = "0123456789ab";
    mocks.requireApiPermission.mockResolvedValue({ session });
    mocks.assertServerTeamAccess.mockResolvedValue({ ok: true as const, server: { id: "srv", teamId: "team-a" } });
  });
  afterEach(() => {
    vi.useRealTimers();
    if (previousHostname === undefined) delete process.env.HOSTNAME;
    else process.env.HOSTNAME = previousHostname;
  });

  it("marks them in the hub host's list, and nothing else", async () => {
    engineListsContainers(daemon);
    const response = await route.GET(new NextRequest("http://local/api/docker/containers"));
    const body = await response.json() as { data: Array<{ Id: string; VchControlPlane?: string }> };
    expect(body.data.map((container) => container.VchControlPlane)).toEqual(["self", "member", undefined]);
  });

  it.each(["stop", "remove"] as const)("refuses to %s the container the console runs in, even with a confirmation", async (action) => {
    engineListsContainers(daemon);
    const response = await act({ id: SELF, action, confirmSelfTarget: true });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ details: { selfTarget: true, requiresConfirmation: false, containers: ["vcontrolhub-app-1"] } });
    // The engine was only asked for the list.
    expect(lifecycleCalls()).toEqual([]);
    expect(mocks.auditUserAction).not.toHaveBeenCalled();
  });

  it("needs the typed confirmation to stop the database or restart the console", async () => {
    engineListsContainers(daemon);
    const database = await act({ id: "vcontrolhub-postgres-1", action: "stop" });
    expect(database.status).toBe(409);
    expect(await database.json()).toMatchObject({ details: { selfTarget: true, requiresConfirmation: true } });
    engineListsContainers(daemon);
    expect((await act({ id: SELF.slice(0, 12), action: "restart" })).status).toBe(409);
    expect(lifecycleCalls()).toEqual([]);
  });

  it("runs the confirmed action and records it as a WARNING on the control plane", async () => {
    engineListsContainers(daemon);
    engineAnswers(204);
    const response = await act({ id: DATABASE, action: "restart", confirmSelfTarget: true });
    expect(response.status).toBe(200);
    expect(lifecycleCalls()).toEqual([`/containers/${DATABASE}/restart`]);
    expect(mocks.auditUserAction).toHaveBeenCalledWith("u1", "docker.container.restart",
      { containerId: DATABASE, containerName: "vcontrolhub-postgres-1", serverId: "hub-host", status: 204, ok: true, selfTarget: true }, "WARNING", null);
  });

  it("does not stand in the way of anyone else's container", async () => {
    engineListsContainers(daemon);
    engineAnswers(204);
    const response = await act({ id: OTHER, action: "stop" });
    expect(response.status).toBe(200);
    expect(lifecycleCalls()).toEqual([`/containers/${OTHER}/stop`]);
    // The container name makes the audit row identifiable after deletion.
    expect(mocks.auditUserAction).toHaveBeenCalledWith("u1", "docker.container.stop",
      { containerId: OTHER, containerName: "shop-web-1", serverId: "hub-host", status: 204, ok: true }, "INFO", null);
  });

  it.each(["a", "01", "012", "db0", "aa1"])("refuses the id prefix %s the daemon would resolve but the guard does not match", async (id) => {
    // Docker takes any unique id prefix. One of one to three characters matched nothing in the guard's lookup,
    // so the request went to the daemon unchecked and stopped the console's own container.
    for (const action of ["stop", "restart", "remove"] as const) {
      engineListsContainers(daemon);
      const response = await act({ id, action, confirmSelfTarget: true });
      expect(response.status, `${action} ${id}`).toBe(404);
      expect(JSON.stringify(await response.json()), `${action} ${id}`).toContain(id);
    }
    expect(lifecycleCalls()).toEqual([]);
    expect(mocks.auditUserAction).not.toHaveBeenCalled();
  });

  it("refuses a target the list does not hold, and an id prefix two containers share", async () => {
    engineListsContainers(daemon);
    expect((await act({ id: "no-such-container", action: "stop" })).status).toBe(404);
    const twins = [{ Id: "abcd" + "1".repeat(60), Names: ["/one"] }, { Id: "abcd" + "2".repeat(60), Names: ["/two"] }];
    engineListsContainers(twins);
    expect((await act({ id: "abcd", action: "stop" })).status).toBe(404);
    expect(lifecycleCalls()).toEqual([]);
  });

  it("acts on the full id of the container it checked, whatever spelling the request used", async () => {
    engineListsContainers(daemon);
    engineAnswers(204);
    expect((await act({ id: "shop-web-1", action: "stop" })).status).toBe(200);
    engineListsContainers(daemon);
    engineAnswers(204);
    expect((await act({ id: OTHER.slice(0, 12), action: "restart" })).status).toBe(200);
    expect(lifecycleCalls()).toEqual([`/containers/${OTHER}/stop`, `/containers/${OTHER}/restart`]);
    // The control plane is recognised by a short spelling as well.
    engineListsContainers(daemon);
    expect((await act({ id: SELF.slice(0, 4), action: "stop", confirmSelfTarget: true })).status).toBe(409);
    expect(lifecycleCalls()).toHaveLength(2);
  });

  it("sends nothing when the list cannot be read, and reports an engine that is down as down", async () => {
    // The list answers with an error: nothing says whether the target is the console itself.
    httpRequestMock.mockImplementationOnce((_options, callback) => {
      const handlers: Record<string, (chunk?: Buffer) => void> = {};
      callback({ statusCode: 500, on: vi.fn((event: string, handler: (chunk?: Buffer) => void) => { handlers[event] = handler; }) });
      handlers.data?.(Buffer.from(JSON.stringify({ message: "boom" })));
      handlers.end?.();
      return { on: vi.fn(), write: vi.fn(), end: vi.fn(), destroy: vi.fn() };
    });
    const unverified = await act({ id: SELF, action: "stop" });
    expect(unverified.status).toBe(503);
    expect(lifecycleCalls()).toEqual([]);
    expect(mocks.auditUserAction).not.toHaveBeenCalled();
    // No socket at all: the usual "Docker is unavailable", audited, and still no lifecycle request.
    httpRequestMock.mockImplementationOnce(() => {
      const handlers: Record<string, (error?: Error) => void> = {};
      const request = {
        on: vi.fn((event: string, handler: (error?: Error) => void) => { handlers[event] = handler; return request; }),
        write: vi.fn(), destroy: vi.fn(),
        end: vi.fn(() => { handlers.error?.(Object.assign(new Error("ENOENT"), { code: "ENOENT" })); }),
      };
      return request;
    });
    const down = await act({ id: "012", action: "stop" });
    expect(down.status).toBe(503);
    expect(await down.json()).toMatchObject({ ok: false, dockerAvailable: false });
    expect(lifecycleCalls()).toEqual([]);
    expect(mocks.auditUserAction).toHaveBeenCalledWith("u1", "docker.container.stop",
      expect.objectContaining({ containerId: "012", ok: false, status: 503, dockerAvailable: false }), "INFO", null);
  });

  it("does not list or guard a customer's server: none of this runs there", async () => {
    const dockerRequest = vi.spyOn(engine, "dockerRequest")
      .mockResolvedValueOnce({ scope: engine.remoteVpsDockerScope("srv", "server"), result: { ok: true, status: 204, data: {} } })
      .mockResolvedValueOnce({ scope: engine.remoteVpsDockerScope("srv", "server"), result: { ok: true, status: 200, data: { Name: "/customer-app" } } });
    try {
      const response = await act({ id: SELF, action: "stop", serverId: "srv" });
      expect(response.status).toBe(200);
      // No list, no guard: the action, then (after it, so it is not held up) the name for the audit row.
      expect(dockerRequest.mock.calls.map(([path]) => path)).toEqual([`/containers/${SELF}/stop`, `/containers/${SELF}/json`]);
      expect(mocks.auditUserAction).toHaveBeenCalledWith("u1", "docker.container.stop",
        expect.objectContaining({ containerId: SELF, containerName: "customer-app", serverId: "srv" }), "INFO", "team-a");
    } finally { dockerRequest.mockRestore(); }
  });
});
