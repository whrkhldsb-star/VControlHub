import { describe, expect, it, vi } from "vitest";

const { requireApiPermissionMock, collectServerMetricsMock, serverFindUniqueMock } = vi.hoisted(
  () => ({
    requireApiPermissionMock: vi.fn(),
    collectServerMetricsMock: vi.fn(),
    serverFindUniqueMock: vi.fn<() => Promise<{ id: string; teamId: string | null; host?: string } | null>>(async () => ({ id: "srv_1", teamId: null })),
  }),
);

vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: requireApiPermissionMock,
}));

vi.mock("@/lib/auth/api-session", () => ({
  requireApiSession: vi.fn(async () => ({
    userId: "u1",
    username: "admin",
    roles: ["admin"],
  })),
  isSessionPayload: (value: unknown) =>
    Boolean(value && typeof value === "object" && value !== null && "userId" in value),
}));

vi.mock("@/lib/auth/authorization", () => ({
  sessionHasPermission: vi.fn(() => true),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    server: { findUnique: serverFindUniqueMock },
  },
}));

vi.mock("@/lib/server/monitor", () => ({
  checkServerNow: collectServerMetricsMock,
}));

import { GET } from "../route";

describe("/api/servers/monitor", () => {
  it("returns 403 when the session lacks server read permission", async () => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValueOnce(
      Response.json({ error: "权限不足" }, { status: 403 }),
    );

    const response = await GET(
      new Request("https://example.com/api/servers/monitor?serverId=srv_1"),
    );

    expect(response.status).toBe(403);
    expect(requireApiPermissionMock).toHaveBeenCalledWith("server:read");
    expect(collectServerMetricsMock).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({ error: "权限不足" });
  });

  it("collects metrics when the session has server read permission", async () => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "u_1", username: "admin", roles: ["admin"], permissions: ["server:read"] },
    });
    collectServerMetricsMock.mockResolvedValueOnce({
      ok: true,
      cpu: { usagePercent: 12 },
    });

    const response = await GET(
      new Request("https://example.com/api/servers/monitor?serverId=srv_1"),
    );

    expect(response.status).toBe(200);
    expect(requireApiPermissionMock).toHaveBeenCalledWith("server:read");
    // Not bound to the request signal: one probe serves every caller for 30 s.
    expect(collectServerMetricsMock).toHaveBeenCalledWith("srv_1", expect.objectContaining({ id: "srv_1" }));
    await expect(response.json()).resolves.toMatchObject({ ok: true });
  });
  it("rechecks the target after collection and isolates the cache when it moves", async () => {
    const read = () => GET(new Request("https://example.com/api/servers/monitor?serverId=cache-test"));
    const identity = { id: "cache-test", teamId: null, host: "one.test" };
    requireApiPermissionMock.mockResolvedValue({ session: { userId: "operator", roles: ["admin"] } });
    serverFindUniqueMock.mockResolvedValueOnce(identity).mockResolvedValueOnce(null);
    collectServerMetricsMock.mockResolvedValueOnce({ cpu: 10 });
    expect((await read()).status).toBe(404);
    const changed = { ...identity, host: "two.test" };
    serverFindUniqueMock.mockResolvedValue(changed);
    collectServerMetricsMock.mockResolvedValueOnce({ cpu: 20 });
    expect(await (await read()).json()).toEqual({ cpu: 20 });
    expect(collectServerMetricsMock).toHaveBeenLastCalledWith(identity.id, changed);
  });

  it("answers a reader in the reader's language, not in that of whoever probed the server a moment before", async () => {
    vi.clearAllMocks();
    const read = async (locale: string) => (await GET(new Request("https://example.com/api/servers/monitor?serverId=two-languages", { headers: { cookie: `vps-locale=${locale}` } }))).json();
    requireApiPermissionMock.mockResolvedValue({ session: { userId: "operator", roles: ["admin"] } });
    serverFindUniqueMock.mockResolvedValue({ id: "two-languages", teamId: null });
    collectServerMetricsMock.mockResolvedValueOnce({ error: "尚未收到指标" }).mockResolvedValueOnce({ error: "No metrics yet" });
    expect(await read("zh")).toEqual({ error: "尚未收到指标" });
    expect(await read("en")).toEqual({ error: "No metrics yet" });
    expect(await read("zh")).toEqual({ error: "尚未收到指标" });
    expect(collectServerMetricsMock).toHaveBeenCalledTimes(2);
  });

});
