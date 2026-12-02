import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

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

// The hub-host scope (no serverId) is platform infrastructure, so these
// existing cases run as a platform manager. `tenantSession` below is the
// operator-shaped caller that must not reach it.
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
  roles: ["operator"],
  permissions: ["docker:manage"],
  currentTeamId: "team-a",
};

function mockDockerResponse(statusCode: number, data: unknown) {
  httpRequestMock.mockImplementationOnce((_options, callback) => {
    const handlers: Record<string, (chunk?: Buffer) => void> = {};
    const response = {
      statusCode,
      on: vi.fn((event: string, handler: (chunk?: Buffer) => void) => {
        handlers[event] = handler;
      }),
    };
    callback(response);
    handlers.data?.(Buffer.from(JSON.stringify(data)));
    handlers.end?.();
    return { on: vi.fn(), write: vi.fn(), end: vi.fn(), destroy: vi.fn() };
  });
}

describe("/api/docker/resources", () => {
  it.each([["networks", 403, 403], ["volumes", 301, 502]] as const)("surfaces upstream failures for %s instead of returning an empty success", async (type, upstream, expected) => {
    mockDockerResponse(upstream, { message: "upstream declined" });
    const response = await route.GET(new NextRequest(`http://local/api/docker/resources?type=${type}`));
    expect(response.status).toBe(expected);
    expect(await response.json()).toMatchObject({ ok: false, data: { message: "upstream declined" } });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiPermission.mockResolvedValue({ session });
    mocks.assertServerTeamAccess.mockResolvedValue({
      ok: true as const,
      server: { id: "srv-1", teamId: "team-a" },
    });
  });

  describe("hub-host scope", () => {
    it("403s a request with no serverId from a tenant-level operator", async () => {
      mocks.requireApiPermission.mockResolvedValue({ session: tenantSession });

      const response = await route.GET(
        new NextRequest("http://local/api/docker/resources?type=networks"),
      );

      expect(response.status).toBe(403);
      // Never reaches the platform's own daemon.
      expect(httpRequestMock).not.toHaveBeenCalled();
    });

    it("403s a hub-host volume removal from a tenant-level operator", async () => {
      mocks.requireApiPermission.mockResolvedValue({ session: tenantSession });

      const response = await route.POST(
        new NextRequest("http://local/api/docker/resources", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: "volumes", action: "delete", name: "app_storage" }),
        }),
      );

      expect(response.status).toBe(403);
      expect(httpRequestMock).not.toHaveBeenCalled();
    });
  });

  it("lists Docker networks", async () => {
    mockDockerResponse(200, [{ Name: "bridge", Id: "net1", Driver: "bridge" }]);

    const response = await route.GET(new NextRequest("http://local/api/docker/resources?type=networks"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(mocks.requireApiPermission).toHaveBeenCalledWith("docker:manage");
    expect(httpRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/networks", method: "GET" }),
      expect.any(Function),
    );
    expect(body).toMatchObject({ ok: true, status: 200, data: [{ Name: "bridge" }] });
  });

  it("creates a Docker volume and audits the action", async () => {
    mockDockerResponse(201, { Name: "cache", Driver: "local" });

    const response = await route.POST(
      new NextRequest("http://local/api/docker/resources", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "volumes", action: "create", name: "cache" }),
      }),
    );

    expect(response.status).toBe(200);
    expect(httpRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/volumes/create", method: "POST" }),
      expect.any(Function),
    );
    const request = httpRequestMock.mock.results[0]!.value;
    expect(request.write).toHaveBeenCalledWith(JSON.stringify({ Name: "cache", Driver: "local" }));
    expect(mocks.auditUserAction).toHaveBeenCalledWith(
      "u1",
      "docker.volume.create",
      { name: "cache", driver: "local", status: 201, ok: true, serverId: "hub-host" },
      "INFO",
      null,
    );
  });

  it("deletes a Docker network with confirmation-grade audit severity", async () => {
    mockDockerResponse(204, null);

    const response = await route.POST(
      new NextRequest("http://local/api/docker/resources", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "networks", action: "delete", name: "old_net" }),
      }),
    );

    expect(response.status).toBe(200);
    expect(httpRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/networks/old_net", method: "DELETE" }),
      expect.any(Function),
    );
    expect(mocks.auditUserAction).toHaveBeenCalledWith(
      "u1",
      "docker.network.delete",
      { name: "old_net", driver: "bridge", status: 204, ok: true, serverId: "hub-host" },
      "WARNING",
      null,
    );
  });

  it("returns unavailable state without error logging when Docker socket is missing", async () => {
    httpRequestMock.mockImplementationOnce((_options, _callback) => {
      const handlers: Record<string, (error?: Error) => void> = {};
      const req = {
        on: vi.fn((event: string, handler: (error?: Error) => void) => {
          handlers[event] = handler;
          return req;
        }),
        write: vi.fn(),
        end: vi.fn(() => {
          handlers.error?.(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
        }),
        destroy: vi.fn(),
      };
      return req;
    });

    const response = await route.GET(new NextRequest("http://local/api/docker/resources?type=volumes"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ dockerAvailable: false, data: { networks: [], volumes: [] } });
    expect(loggerMock.error).not.toHaveBeenCalled();
    expect(loggerMock.warn).toHaveBeenCalled();
  });

  it("rejects remote resource mutations for out-of-team serverId", async () => {
    const { NextResponse } = await import("next/server");
    mocks.assertServerTeamAccess.mockResolvedValueOnce({
      ok: false as const,
      response: NextResponse.json({ error: "Server not found" }, { status: 404 }),
    });

    const response = await route.POST(
      new NextRequest("http://local/api/docker/resources", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "volumes",
          action: "create",
          name: "cache",
          serverId: "srv-foreign",
        }),
      }),
    );

    expect(response.status).toBe(404);
    expect(httpRequestMock).not.toHaveBeenCalled();
    expect(mocks.assertServerTeamAccess).toHaveBeenCalledWith(session, "srv-foreign", "manage");
  });

  it("returns 503 on resource create when Docker is unavailable", async () => {
    httpRequestMock.mockImplementationOnce((_options, _callback) => {
      const handlers: Record<string, (error?: Error) => void> = {};
      const req = {
        on: vi.fn((event: string, handler: (error?: Error) => void) => {
          handlers[event] = handler;
          return req;
        }),
        write: vi.fn(),
        end: vi.fn(() => {
          handlers.error?.(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
        }),
        destroy: vi.fn(),
      };
      return req;
    });

    const response = await route.POST(
      new NextRequest("http://local/api/docker/resources", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "volumes", action: "create", name: "cache" }),
      }),
    );
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.ok).toBe(false);
    expect(body.dockerAvailable).toBe(false);
  });
});
