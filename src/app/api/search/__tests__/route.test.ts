import { beforeEach, describe, expect, it, vi } from "vitest";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    requireApiSession: vi.fn(),
    sessionHasPermission: vi.fn(),
    getRemoteApps: vi.fn(),
    prisma: {
      server: { findMany: vi.fn() },
      playbook: { findMany: vi.fn() },
      quickService: { findMany: vi.fn() },
    },
  },
}));

vi.mock("@/lib/auth/api-session", () => ({
  requireApiSession: mocks.requireApiSession,
  isSessionPayload: (value: unknown) => Boolean(value),
}));
vi.mock("@/lib/auth/authorization", () => ({
  sessionHasPermission: mocks.sessionHasPermission,
}));
vi.mock("@/lib/db", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/quick-service/app-source-sync", () => ({
  getRemoteApps: mocks.getRemoteApps,
}));
vi.mock("@/lib/quick-service/catalog", () => ({ SERVICE_CATALOG: [] }));

const route = await import("../route");

describe("/api/search", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiSession.mockResolvedValue({
      userId: "u1",
      username: "op",
      roles: ["operator"],
      currentTeamId: "team_a",
    });
    mocks.sessionHasPermission.mockReturnValue(false);
    mocks.prisma.server.findMany.mockResolvedValue([]);
    mocks.prisma.playbook.findMany.mockResolvedValue([]);
    mocks.prisma.quickService.findMany.mockResolvedValue([]);
    mocks.getRemoteApps.mockResolvedValue([]);
  });

  it("scopes remote quick-service installs to the caller's team servers", async () => {
    mocks.sessionHasPermission.mockImplementation(
      (_session, permission: string) => permission === "docker:manage",
    );

    const res = await route.GET(new Request("http://local/api/search?q=alist"));

    expect(res.status).toBe(200);
    // Remote installs inherit their Server's strict tenant scope; hub-host
    // installs (serverId null) are not visible to a customer operator.
    expect(mocks.prisma.quickService.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          AND: [{ OR: ["name", "slug", "description", "status", "instanceKey"].map(field => ({ [field]: { contains: "alist", mode: "insensitive" } })) }],
          OR: [{ server: expect.objectContaining({ AND: expect.arrayContaining([{ teamId: "team_a" }]) }) }],
        },
      }),
    );
  });

  it("keeps hub-host installs out of a customer's results and in a platform admin's", async () => {
    mocks.sessionHasPermission.mockImplementation(
      (_session, permission: string) => permission === "docker:manage",
    );
    mocks.prisma.quickService.findMany.mockImplementation(async ({ where }: { where: { OR: Array<Record<string, unknown>> } }) =>
      where.OR.some((clause) => "serverId" in clause && clause.serverId === null)
        ? [{ slug: "hub-secret-tool", name: "Hub Secret Tool", description: "platform only", status: "running", instanceKey: "hub-host" }]
        : [],
    );

    const customer = await (await route.GET(new Request("http://local/api/search?q=secret"))).json();
    expect(customer.results).toEqual([]);

    mocks.requireApiSession.mockResolvedValue({ userId: "a1", username: "root", roles: ["admin"], currentTeamId: null });
    const admin = await (await route.GET(new Request("http://local/api/search?q=secret"))).json();
    expect(admin.results).toEqual([expect.objectContaining({ id: "quick-service:hub-secret-tool", label: "Hub Secret Tool" })]);
  });

  it("does not query quick-services at all without docker:manage", async () => {
    const res = await route.GET(new Request("http://local/api/search?q=alist"));

    expect(res.status).toBe(200);
    expect(mocks.prisma.quickService.findMany).not.toHaveBeenCalled();
  });

  it("scopes servers with the strict server filter", async () => {
    mocks.sessionHasPermission.mockImplementation(
      (_session, permission: string) => permission === "server:read",
    );

    await route.GET(new Request("http://local/api/search?q=web"));

    const where = mocks.prisma.server.findMany.mock.calls[0]?.[0].where;
    expect(where).toMatchObject({ AND: expect.arrayContaining([{ teamId: "team_a" }]) });
  });

  it("links a server hit to a list that shows that server", async () => {
    // The link was /servers?highlight=<id>, a parameter the server list never read: the hit opened the first
    // page of all servers, with the one searched for somewhere on a later page.
    mocks.sessionHasPermission.mockImplementation((_session, permission: string) => permission === "server:read");
    mocks.prisma.server.findMany.mockResolvedValueOnce([{ id: "srv_9", name: "web 01 (prod)", host: "203.0.113.9", description: null }]);

    const response = await route.GET(new Request("http://local/api/search?q=web"));
    const body = await response.json();
    const hit = (body.results as Array<{ id: string; href: string }>).find((result) => result.id === "server:srv_9");
    expect(hit?.href).toBe("/servers?query=web%2001%20(prod)");
  });

  it("links a quick service hit to the page filtered to it, on the tab and target that list it (S5-P2-1)", async () => {
    // Every hit opened the store's first page: an installed app is listed under "installed", on its own server.
    mocks.sessionHasPermission.mockImplementation((_session, permission: string) => permission === "docker:manage");
    mocks.prisma.quickService.findMany.mockResolvedValueOnce([{ slug: "wiki", name: "Team Wiki", description: "notes", serverId: "srv_2" }]);
    mocks.getRemoteApps.mockResolvedValueOnce([{ slug: "ls-heimdall", name: "Heimdall", description: "dashboard", sourceName: "LinuxServer" }]);

    const body = await (await route.GET(new Request("http://local/api/search?q=a"))).json() as { results: Array<{ id: string; href: string; category: string }> };
    expect(body.results.find((result) => result.id === "quick-service:wiki")?.href).toBe("/quick-services?tab=installed&q=Team+Wiki&server=srv_2");
    expect(body.results.find((result) => result.id === "quick-service:ls-heimdall")?.href).toBe("/quick-services?tab=community&q=Heimdall");
    expect(body.results.every((result) => result.category === "quick-service")).toBe(true);
  });
});
