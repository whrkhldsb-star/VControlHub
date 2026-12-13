import { encodePageCursor } from "@/lib/http/page-cursor";
import { permissionVersion } from "@/lib/user/permission-grants";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    requireApiPermission: vi.fn(),
    requireApiSession: vi.fn(),
    auditUserAction: vi.fn(),
    withAccountPermissionChange: vi.fn(),
    setAccountType: vi.fn(),
    listIdentityTemplates: vi.fn(),
    parseNullableBigIntInput: vi.fn((v) => v ?? null),
    prisma: {
      user: { findUnique: vi.fn() },
      team: { findMany: vi.fn() },
      teamMember: { findUnique: vi.fn() },
      storageNode: { findMany: vi.fn() },
      server: { findMany: vi.fn() },
      userServerAccess: { deleteMany: vi.fn(), createMany: vi.fn() },
      userStorageAccess: { deleteMany: vi.fn(), createMany: vi.fn() },
      $transaction: vi.fn(), $queryRaw: vi.fn(),
    },
  },
}));

vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: mocks.requireApiPermission }));
vi.mock("@/lib/auth/api-session", () => ({ requireApiSession: mocks.requireApiSession, isSessionPayload: (value: unknown) => !(value instanceof Response) }));
vi.mock("@/lib/auth/audit-log", () => ({ writeAuditLog: mocks.auditUserAction }));
vi.mock("@/lib/user/account-type", () => ({ withAccountPermissionChange: mocks.withAccountPermissionChange }));
vi.mock("@/lib/auth/identity-template-service", () => ({ identityTemplateOptions: mocks.listIdentityTemplates }));
vi.mock("@/lib/storage/access-control", () => ({
  parseNullableBigIntInput: mocks.parseNullableBigIntInput,
  releaseStorageQuotaGuard: vi.fn(async () => undefined),
}));
vi.mock("@/lib/db", () => ({ prisma: mocks.prisma }));

const route = await import("../route");

const admin = { userId: "admin1", username: "root", roles: ["admin"] as const, mustChangePassword: false, currentTeamId: null };

const initialAccount = {
  id: "user1", username: "alice", displayName: "Alice", roles: [],
  teamMembership: { teamId: "team-a", team: { name: "Acme", deletedAt: null }, identityTemplateId: "identity:operator",
    identityTemplate: { permissions: ["server:read", "server:ssh"] } },
  storageAccess: [], serverAccess: [],
};
const patch = (body: Record<string, unknown>) => route.PATCH(new Request("http://local/api/users/permissions", {
  method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ version: permissionVersion(initialAccount), ...body }),
}));

describe("/api/users/permissions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiPermission.mockResolvedValue({ session: admin });
    mocks.requireApiSession.mockResolvedValue(admin);
    mocks.prisma.$queryRaw.mockResolvedValue([{ id: "team-a", bytes: "123" }]);
    mocks.listIdentityTemplates.mockResolvedValue({ nextCursor: null, items: [
      { id: "identity:operator", name: "客户运维", isBuiltin: true, permissions: ["server:read", "server:ssh"] },
    ] });
    mocks.withAccountPermissionChange.mockImplementation(async (_userId, _session, run) => run(mocks.prisma, mocks.setAccountType));
    mocks.prisma.team.findMany.mockResolvedValue([{ id: "team-a", name: "Acme" }]);
    mocks.prisma.storageNode.findMany.mockResolvedValue([{ id: "node-a" }]);
    mocks.prisma.server.findMany.mockResolvedValue([]);
    mocks.prisma.teamMember.findUnique.mockResolvedValue({ teamId: "team-a" });
    mocks.prisma.user.findUnique.mockResolvedValue(initialAccount);
  });

  it("requires the platform-only user:manage permission", async () => {
    await route.GET(new Request("http://local/api/users/permissions?userId=user1"));
    expect(mocks.requireApiPermission).toHaveBeenCalledWith("user:manage");
  });

  it("GET describes a customer account: customer, template and effective permissions", async () => {
    const res = await route.GET(new Request("http://local/api/users/permissions?userId=user1"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.user).toMatchObject({
      accountType: "customer",
      teamId: "team-a",
      identityTemplateId: "identity:operator",
      effectivePermissions: expect.arrayContaining(["server:read", "server:ssh", "team:read", "user:read"]),
    });
    expect(body.customers).toEqual([{ id: "team-a", name: "Acme" }]);
    // Narrowing choices come from the account's own customer only.
    expect(mocks.prisma.server.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { teamId: "team-a", team: { deletedAt: null } } }));
  });

  it("GET reports a platform administrator without customer resources", async () => {
    mocks.prisma.user.findUnique.mockResolvedValueOnce({
      id: "admin2", username: "ops", displayName: null,
      roles: [{ role: { key: "admin" } }], teamMembership: null, storageAccess: [], serverAccess: [],
    });
    const res = await route.GET(new Request("http://local/api/users/permissions?userId=admin2"));
    const body = await res.json();
    expect(body.user.accountType).toBe("admin");
    expect(body.storageNodes).toEqual([]);
    expect(mocks.prisma.server.findMany).not.toHaveBeenCalled();
  });

  it.each([false, true])("preserves an inactive membership without offering its resources (archived=%s)", async archived => {
    mocks.prisma.user.findUnique.mockResolvedValueOnce({ ...initialAccount, teamMembership: archived ? {
      ...initialAccount.teamMembership, team: { name: "Old customer", deletedAt: new Date() },
    } : null });
    const res = await route.GET(new Request("http://local/api/users/permissions?userId=user1&includeAssigned=1"));
    expect((await res.json()).user).toMatchObject({ accountType: "customer", teamId: null, identityTemplateId: null,
      inactiveMembership: archived ? { kind: "archived", teamId: "team-a", name: "Old customer", identityTemplateId: "identity:operator" } : { kind: "unassigned" },
      storageAccess: [], serverAccess: [],
    });
    expect(mocks.prisma.server.findMany).not.toHaveBeenCalled();
    expect(mocks.prisma.storageNode.findMany).not.toHaveBeenCalled();
  });

  it("refuses a stale or missing read version before touching either grant family", async () => {
    const first = await (await route.GET(new Request("http://local/api/users/permissions?userId=user1"))).json();
    mocks.prisma.user.findUnique.mockResolvedValue({ ...initialAccount, serverAccess: [{ serverId: "new-deny", canRead: false }] });
    for (const version of [first.version, undefined]) {
      const response = await patch({ userId: "user1", version, serverAccess: [], serverAccessScopeIds: ["new-deny"] });
      expect(response.status).toBe(409);
    }
    expect(mocks.prisma.userServerAccess.deleteMany).not.toHaveBeenCalled();
  });

  it("returns a stable next page and resolves an assigned resource by id within its customer", async () => {
    mocks.prisma.server.findMany.mockResolvedValueOnce([{ id: "a", name: "web" }, { id: "b", name: "web" }]);
    const first = await (await route.GET(new Request("http://local/api/users/permissions?userId=user1&pageSize=1&search=web"))).json();
    expect(first.servers).toEqual([{ id: "a", name: "web" }]);
    expect(first.nextCursor.servers).toBe(encodePageCursor({ id: "a", name: "web" }));
    expect(mocks.prisma.server.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ take: 2,
      where: { teamId: "team-a", team: { deletedAt: null }, name: { contains: "web", mode: "insensitive" } } }));
    mocks.prisma.user.findUnique.mockResolvedValue({ ...initialAccount, serverAccess: [{ serverId: "z", canRead: false }] });
    mocks.prisma.server.findMany.mockResolvedValueOnce([{ id: "z" }]);
    const assigned = await (await route.GET(new Request("http://local/api/users/permissions?userId=user1&pageSize=1&id=z"))).json();
    expect(assigned.user.serverAccess).toEqual([{ serverId: "z", canRead: false }]);
    expect(mocks.prisma.server.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: expect.objectContaining({ teamId: "team-a", id: "z" }) }));
  });

  it("includes only the saved customer's assignments outside the option page on the editor's initial read", async () => {
    const nodeGrant = (teamId: string) => ({
      id: teamId, storageNodeId: teamId, storageNode: { id: teamId, name: teamId, teamId },
      pathPrefix: "", quotaBytes: null, maxFileBytes: null, createdAt: new Date(), updatedAt: new Date(),
    });
    const serverGrant = (teamId: string) => ({ serverId: teamId, server: { id: teamId, name: teamId, teamId } });
    mocks.prisma.user.findUnique.mockResolvedValue({ ...initialAccount,
      serverAccess: ["team-a", "former-team"].map(serverGrant), storageAccess: ["team-a", "former-team"].map(nodeGrant) });
    const url = "http://local/api/users/permissions?userId=user1&pageSize=1&includeAssigned=1";
    const body = await (await route.GET(new Request(url))).json();
    expect(body.servers).toEqual([]);
    expect(body.storageNodes).toEqual([{ id: "node-a" }]);
    expect(body.user.serverAccess).toEqual([serverGrant("team-a")]);
    expect(body.user.storageAccess.map((row: { storageNodeId: string }) => row.storageNodeId)).toEqual(["team-a"]);
    expect(mocks.prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(body.user.storageAccess[0].usedBytes).toBe("123");
  });

  it("browses a single picker without loading grants, usage, customers or the other option lists", async () => {
    mocks.prisma.server.findMany.mockResolvedValueOnce([{ id: "s2" }]);
    const url = "http://local/api/users/permissions?userId=user1&resource=servers&serverAfter=" + encodePageCursor({ name: "one", id: "s1" }) + "&search=ops&pageSize=1";
    const body = await (await route.GET(new Request(url))).json();
    expect(body.servers).toEqual([{ id: "s2" }]);
    expect(body).not.toHaveProperty("user");
    const { select } = mocks.prisma.user.findUnique.mock.calls[0]![0];
    expect(select).not.toHaveProperty("serverAccess");
    expect(select).not.toHaveProperty("storageAccess");
    expect(mocks.prisma.server.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { teamId: "team-a", team: { deletedAt: null }, name: { contains: "ops", mode: "insensitive" }, OR: [{ name: { gt: "one" } }, { name: "one", id: { gt: "s1" } }] }, take: 2,
    }));
    expect(mocks.prisma.storageNode.findMany).not.toHaveBeenCalled();
    expect(mocks.prisma.team.findMany).not.toHaveBeenCalled();
    expect(mocks.listIdentityTemplates).not.toHaveBeenCalled();
    expect(mocks.prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("PATCH changes the account type through the account service", async () => {
    const res = await patch({ userId: "user1", account: { type: "customer", teamId: "team-b", identityTemplateId: "identity:files" } });
    expect(res.status).toBe(200);
    expect(mocks.withAccountPermissionChange).toHaveBeenCalledWith("user1", admin, expect.any(Function), undefined, "team-b");
    expect(mocks.setAccountType).toHaveBeenCalledWith({ type: "customer", teamId: "team-b", identityTemplateId: "identity:files" });
  });

  it("PATCH never lets an administrator edit its own account", async () => {
    const res = await patch({ userId: "admin1", account: { type: "customer", teamId: "team-a" } });
    expect(res.status).toBe(403);
    expect(mocks.setAccountType).not.toHaveBeenCalled();
  });

  it("PATCH narrows servers only within the account's customer", async () => {
    mocks.prisma.server.findMany.mockResolvedValueOnce([{ id: "srv-1" }]);
    const grant = { serverId: "srv-1", canRead: true, canConnect: false, canManage: false, canFileRead: true, canFileWrite: false, canFileDelete: false };
    const res = await patch({ userId: "user1", serverAccess: [grant], serverAccessScopeIds: ["srv-1"] });
    expect(res.status).toBe(200);
    expect(mocks.prisma.server.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ["srv-1"] }, teamId: "team-a" } }));
    expect(mocks.prisma.userServerAccess.createMany).toHaveBeenCalledWith({ data: [{ userId: "user1", ...grant }] });
  });

  it("PATCH keeps a storage grant with every flag cleared, which blocks that node", async () => {
    mocks.prisma.storageNode.findMany.mockResolvedValueOnce([{ id: "node-a" }]);
    const res = await patch({
      userId: "user1",
      storageAccess: [{ storageNodeId: "node-a", pathPrefix: "", canRead: false, canWrite: false, canDelete: false }],
      storageAccessScopeIds: ["node-a"],
    });
    expect(res.status).toBe(200);
    expect(mocks.prisma.userStorageAccess.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ userId: "user1", storageNodeId: "node-a", canRead: false, canWrite: false, canDelete: false })],
      skipDuplicates: true,
    });
  });

  it("PATCH refuses resource narrowing for an account without a customer", async () => {
    mocks.prisma.user.findUnique.mockResolvedValueOnce({ ...initialAccount, teamMembership: null });
    const res = await patch({ userId: "user1", version: permissionVersion({ ...initialAccount, teamMembership: null }), serverAccess: [], serverAccessScopeIds: [] });
    expect(res.status).toBe(400);
  });

  it("rejects malformed quotas before replacing any storage grants", async () => {
    const res = await patch({
      userId: "user1",
      storageAccess: [{ storageNodeId: "node-a", pathPrefix: "docs", canRead: true, quotaBytes: "unlimited-ish" }],
      storageAccessScopeIds: ["node-a"],
    });
    expect(res.status).toBe(400);
    expect(mocks.prisma.userStorageAccess.deleteMany).not.toHaveBeenCalled();
  });

  it("rejects duplicate normalized storage paths instead of silently dropping one", async () => {
    const res = await patch({
      userId: "user1",
      storageAccess: [
        { storageNodeId: "node-a", pathPrefix: "docs/", canRead: true },
        { storageNodeId: "node-a", pathPrefix: "/docs", canRead: true },
      ],
      storageAccessScopeIds: ["node-a"],
    });
    expect(res.status).toBe(400);
    expect(mocks.prisma.userStorageAccess.deleteMany).not.toHaveBeenCalled();
  });

  it("rejects unsafe storage paths before replacing existing grants", async () => {
    const res = await patch({
      userId: "user1",
      storageAccess: [{ storageNodeId: "node-a", pathPrefix: "../secret", canRead: true }],
      storageAccessScopeIds: ["node-a"],
    });
    expect(res.status).toBe(400);
    expect(mocks.prisma.userStorageAccess.deleteMany).not.toHaveBeenCalled();
  });
});
