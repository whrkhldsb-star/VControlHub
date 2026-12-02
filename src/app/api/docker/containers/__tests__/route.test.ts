import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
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
vi.mock("@/lib/audit/service", () => ({
  auditUserAction: mocks.auditUserAction,
}));
vi.mock("@/lib/server/team-access", () => ({
  assertServerTeamAccess: mocks.assertServerTeamAccess,
}));
vi.mock("@/lib/logging", () => ({ createLogger: () => loggerMock }));
vi.mock("node:http", () => ({ default: { request: httpRequestMock } }));

const route = await import("../route");
const engine = await import("@/lib/docker/engine-client");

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
      message: "Docker is not installed or Docker socket is unavailable",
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
        path: "/containers/app_1?force=true",
        method: "DELETE",
      }),
      expect.any(Function),
    );
    expect(mocks.auditUserAction).toHaveBeenCalledWith(
      "u1",
      "docker.container.remove",
      {
        containerId: "app_1",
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
    expect(body).toEqual({ error: "Server not found" });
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
