import { beforeEach, describe, expect, it, vi } from "vitest";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    requireApiPermission: vi.fn(),
    requireApiSession: vi.fn(),
    hashPassword: vi.fn(),
    auditUserAction: vi.fn(),
    writeAuditLog: vi.fn(),
    assertAdminAccessMayBeRemoved: vi.fn(),
    withAdminInvariantLock: vi.fn(),
    assertCurrentUserManager: vi.fn(),
    transactionUpdate: vi.fn(),
    assertUserInActorScope: vi.fn(),
    userDirectoryWhere: vi.fn(),
    isGlobalTeamManager: vi.fn(),
    clearLockouts: vi.fn(),
    lockedUntil: vi.fn(),
    prisma: {
      user: {
        findMany: vi.fn(),
        findUnique: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
        count: vi.fn(),
      },
      role: {
        findMany: vi.fn(),
        findUnique: vi.fn(),
      },
      userRole: {
        create: vi.fn(),
        createMany: vi.fn(),
        deleteMany: vi.fn(),
      },
      teamMember: {
        upsert: vi.fn(),
        findUnique: vi.fn(),
      },
      team: { findUnique: vi.fn() },
      identityTemplate: { findUnique: vi.fn() },
      setting: {
        findUnique: vi.fn(),
        findMany: vi.fn(),
      },
      $transaction: vi.fn(),
      $queryRaw: vi.fn(),
    },
  },
}));

vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: mocks.requireApiPermission,
}));
vi.mock("@/lib/auth/api-session", () => ({ requireApiSession: mocks.requireApiSession, isSessionPayload: (value: unknown) => !(value instanceof Response) }));
vi.mock("@/lib/auth/password", () => ({
  hashPassword: mocks.hashPassword,
}));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.auditUserAction, writeAuditLog: mocks.writeAuditLog }));
vi.mock("@/lib/user/row-lock", () => ({ assertCurrentUserManager: mocks.assertCurrentUserManager, lockManagedAccount: vi.fn() }));
vi.mock("@/lib/user/admin-invariant", () => ({
  assertAdminAccessMayBeRemoved: mocks.assertAdminAccessMayBeRemoved,
  withAdminInvariantLock: mocks.withAdminInvariantLock,
  withAccountTransaction: (run: (db: typeof mocks.prisma) => unknown) => mocks.prisma.$transaction(run),
}));
vi.mock("@/lib/auth/team-scope", async original => ({
  ...await original<typeof import("@/lib/auth/team-scope")>(),
  assertUserInActorScope: mocks.assertUserInActorScope,
  userDirectoryWhere: mocks.userDirectoryWhere,
  isGlobalTeamManager: mocks.isGlobalTeamManager,
}));
vi.mock("@/lib/db", () => ({
  prisma: mocks.prisma,
  isUniqueViolation: () => false,
}));
vi.mock("@/lib/rate-limit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rate-limit")>()),
  accountWideLockedUntilAsync: mocks.lockedUntil,
}));
vi.mock("@/lib/auth/login-lockout", () => ({ clearAccountLoginLockoutsAsync: mocks.clearLockouts }));

const route = await import("../route");

const session = {
  userId: "admin1",
  username: "root",
  roles: ["admin"] as const,
  mustChangePassword: true,
  currentTeamId: "team-a",
  user: { id: "admin1" },
};

describe("/api/users", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiPermission.mockResolvedValue({ session });
    mocks.requireApiSession.mockResolvedValue(session);
    mocks.hashPassword.mockResolvedValue("hashed-password");
    mocks.assertUserInActorScope.mockResolvedValue(undefined);
    // The route's platform-admin guard treats non-global managers specially;
    // these tests use an admin session, which a real isGlobalTeamManager call
    // would classify as global.
    mocks.isGlobalTeamManager.mockReturnValue(true);
    mocks.assertAdminAccessMayBeRemoved.mockResolvedValue(undefined);
    mocks.prisma.$queryRaw.mockResolvedValue([{ id: "locked" }]);
    mocks.withAdminInvariantLock.mockImplementation(async (operation) => operation(mocks.prisma));
    mocks.userDirectoryWhere.mockReturnValue({
      OR: [{ id: "admin1" }, { teamMembership: { is: { teamId: "team-a" } } }],
    });
    mocks.prisma.$transaction.mockImplementation(async (callback) => callback(mocks.prisma));
    mocks.prisma.user.findUnique.mockResolvedValue(null);
    mocks.prisma.setting.findUnique.mockResolvedValue(null);
    mocks.prisma.setting.findMany.mockResolvedValue([]);
    mocks.prisma.user.create.mockResolvedValue({ id: "user1", username: "alice" });
    mocks.prisma.role.findMany.mockResolvedValue([
      { id: "role-viewer", key: "viewer" },
      { id: "role-operator", key: "operator" },
    ]);
    mocks.prisma.role.findUnique.mockResolvedValue({ id: "role-admin" });
    mocks.prisma.team.findUnique.mockResolvedValue({ deletedAt: null });
    mocks.prisma.identityTemplate.findUnique.mockResolvedValue({ id: "identity:operator" });
    mocks.clearLockouts.mockResolvedValue(undefined);
    mocks.lockedUntil.mockResolvedValue(null);
  });

  const patch = (body: unknown) => route.PATCH(new Request("http://local/api/users", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }));

  describe("sign-in lockouts (S5-P2-8)", () => {
    it("lifts an account's lockouts as an audited action that changes nothing else of it", async () => {
      mocks.prisma.user.findUnique.mockResolvedValue({ username: "alice", twoFactorEnabled: false, teamMembership: { teamId: "team-b" } });
      const res = await patch({ userId: "user1", action: "unlock_login" });
      expect(res.status).toBe(200);
      expect(mocks.assertUserInActorScope).toHaveBeenCalledWith(session, "user1", mocks.prisma);
      expect(mocks.clearLockouts).toHaveBeenCalledWith("alice");
      // Its sessions and API tokens stay: nothing of the account itself is written.
      expect(mocks.prisma.user.update).not.toHaveBeenCalled();
      expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
        action: "user.unlock_login", severity: "WARNING", teamId: "team-b", detail: { targetUsername: "alice" },
      }), mocks.prisma);
      // Lifted before the record is written: a store that is down leaves no row saying it was done.
      expect(mocks.clearLockouts.mock.invocationCallOrder[0]!).toBeLessThan(mocks.writeAuditLog.mock.invocationCallOrder[0]!);
    });

    it("writes no record when the lockouts could not be lifted", async () => {
      mocks.prisma.user.findUnique.mockResolvedValue({ username: "alice", twoFactorEnabled: false, teamMembership: null });
      mocks.clearLockouts.mockRejectedValue(new Error("redis down"));
      const res = await patch({ userId: "user1", action: "unlock_login" });
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(mocks.writeAuditLog).not.toHaveBeenCalled();
    });

    it("lifts them with a password reset too, so the owner is not kept out by their own mistyping", async () => {
      mocks.prisma.user.findUnique.mockResolvedValue({ username: "alice", twoFactorEnabled: false, teamMembership: null });
      mocks.prisma.user.update.mockResolvedValue({ id: "user1" });
      expect((await patch({ userId: "user1", action: "reset_password", newPassword: "Secret123" })).status).toBe(200);
      expect(mocks.clearLockouts).toHaveBeenCalledWith("alice");
      mocks.clearLockouts.mockClear();
      expect((await patch({ userId: "user1", action: "disable" })).status).toBe(200);
      expect(mocks.clearLockouts).not.toHaveBeenCalled();
    });

    it("tells whoever may lift it which accounts are locked for every address", async () => {
      mocks.prisma.user.findMany.mockResolvedValue([
        { id: "u1", username: "alice", displayName: null, status: "ACTIVE", mustChangePassword: false, twoFactorEnabled: false, createdAt: new Date(), updatedAt: new Date(), roles: [], teamMembership: null },
        { id: "u2", username: "bob", displayName: null, status: "ACTIVE", mustChangePassword: false, twoFactorEnabled: false, createdAt: new Date(), updatedAt: new Date(), roles: [], teamMembership: null },
      ]);
      mocks.prisma.user.count.mockResolvedValue(2);
      mocks.lockedUntil.mockImplementation(async (username: string) => (username === "bob" ? Date.parse("2026-12-10T12:00:00Z") : null));
      const body = await (await route.GET(new Request("http://local/api/users"))).json();
      expect(body.users.map((user: { username: string; loginLockedUntil: string | null }) => [user.username, user.loginLockedUntil])).toEqual([["alice", null], ["bob", "2026-12-10T12:00:00.000Z"]]);
    });
  });

  it("narrows the directory by status and by customer, inside what the session may read (S2-P2-11)", async () => {
    mocks.prisma.user.findMany.mockResolvedValue([]);
    mocks.prisma.user.count.mockResolvedValue(0);
    const scope = { OR: [{ id: "admin1" }, { teamMembership: { is: { teamId: "team-a" } } }] };
    const whereFor = async (query: string) => {
      mocks.prisma.user.findMany.mockClear();
      await route.GET(new Request(`http://local/api/users?${query}`));
      return mocks.prisma.user.findMany.mock.calls[0]![0].where;
    };
    expect(await whereFor("status=DISABLED&customer=team-b")).toEqual({ AND: [scope, { status: "DISABLED" }, { teamMembership: { is: { teamId: "team-b" } } }] });
    expect(await whereFor("customer=admins")).toEqual({ AND: [scope, { roles: { some: { role: { key: "admin" } } } }] });
    expect(await whereFor("customer=none")).toEqual({ AND: [scope, { teamMembership: null, roles: { none: { role: { key: "admin" } } } }] });
    expect((await route.GET(new Request("http://local/api/users?status=LOCKED"))).status).toBe(400);
  });

  const post = (body: unknown) => new Request("http://local/api/users", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  it("lists the directory with each account's type, customer and identity template", async () => {
    mocks.prisma.user.findMany.mockResolvedValue([
      {
        id: "user1", username: "alice", displayName: "Alice", status: "ACTIVE", mustChangePassword: false,
        createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01"),
        roles: [],
        teamMembership: { team: { id: "team-a", name: "Acme", deletedAt: null }, identityTemplate: { id: "identity:operator", name: "客户运维", isBuiltin: true } },
      },
      {
        id: "admin1", username: "root", displayName: null, status: "ACTIVE", mustChangePassword: false,
        createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01"),
        roles: [{ role: { key: "admin" } }],
        teamMembership: null,
      },
    ]);
    mocks.prisma.user.count.mockResolvedValue(2);

    const res = await route.GET(new Request("http://local/api/users"));

    expect(res.status).toBe(200);
    expect(mocks.userDirectoryWhere).toHaveBeenCalledWith(session);
    expect(mocks.prisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { OR: [{ id: "admin1" }, { teamMembership: { is: { teamId: "team-a" } } }] },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: 0,
      take: 50,
    }));
    const body = await res.json();
    expect(body).toMatchObject({ total: 2, page: 1, pageSize: 50, totalPages: 1 });
    expect(body.users[0]).toMatchObject({
      accountType: "customer",
      customer: { id: "team-a", name: "Acme", deleted: false },
      identityTemplate: { id: "identity:operator" },
    });
    expect(body.users[0]).not.toHaveProperty("roles");
    expect(body.users[1]).toMatchObject({ accountType: "admin", customer: null });
  });

  it("searches usernames and display names inside the directory the session may read", async () => {
    mocks.prisma.user.findMany.mockResolvedValue([]);
    mocks.prisma.user.count.mockResolvedValue(0);

    const res = await route.GET(new Request("http://local/api/users?q=%20al_ce%25%20"));

    expect(res.status).toBe(200);
    // Trimmed, and the wildcard characters matched as themselves.
    const contains = { contains: "al\\_ce\\%", mode: "insensitive" };
    const where = {
      AND: [
        { OR: [{ id: "admin1" }, { teamMembership: { is: { teamId: "team-a" } } }] },
        { OR: [{ username: contains }, { displayName: contains }] },
      ],
    };
    expect(mocks.prisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
    expect(mocks.prisma.user.count).toHaveBeenCalledWith({ where });
  });

  it("keeps the member picker's filter beside a search", async () => {
    mocks.prisma.user.findMany.mockResolvedValue([]);
    mocks.prisma.user.count.mockResolvedValue(0);

    await route.GET(new Request("http://local/api/users?unassigned=1&q=bob"));

    const where = mocks.prisma.user.findMany.mock.calls[0]![0].where;
    expect(where.AND).toHaveLength(3);
    expect(where.AND[1]).toEqual({ teamMembership: null, roles: { none: { role: { key: "admin" } } } });
    expect(where.AND[2]).toEqual({ OR: [{ username: { contains: "bob", mode: "insensitive" } }, { displayName: { contains: "bob", mode: "insensitive" } }] });
  });

  it("rejects an unrepresentable directory offset before querying users", async () => {
    const res = await route.GET(new Request("http://local/api/users?page=4294967297&pageSize=1"));
    expect(res.status).toBe(400);
    expect(mocks.prisma.user.findMany).not.toHaveBeenCalled();
    expect(mocks.prisma.user.count).not.toHaveBeenCalled();
  });

  it.each(["multi\nline", "trailing\r", "separator\u2028here"])("applies the same single-line name rule to create and rename", async displayName => {
    const create = await route.POST(post({ username: "operator", password: "Secret123", displayName, account: { type: "admin" } }));
    expect(create.status).toBe(400);
    const rename = await patch({ userId: "u", action: "update_display_name", displayName });
    expect(rename.status).toBe(400);
    expect(mocks.prisma.user.create).not.toHaveBeenCalled();
  });

  it("creates a customer account with its membership in one write", async () => {
    const res = await route.POST(post({
      username: " alice ",
      displayName: " Alice Ops ",
      password: "Secret123",
      account: { type: "customer", teamId: "team-a", identityTemplateId: "identity:operator" },
    }));

    expect(res.status).toBe(200);
    expect(mocks.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(mocks.prisma.user.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        username: "alice",
        displayName: "Alice Ops",
        passwordHash: "hashed-password",
        mustChangePassword: true,
        currentTeamId: "team-a",
        teamMembership: { create: { teamId: "team-a", identityTemplateId: "identity:operator" } },
      }),
      select: { id: true },
    });
    expect(mocks.prisma.user.create.mock.calls[0]![0].data).not.toHaveProperty("roles");
  });

  it("creates a platform administrator without any customer", async () => {
    const res = await route.POST(post({ username: "ops2", password: "Secret123", account: { type: "admin" } }));

    expect(res.status).toBe(200);
    expect(mocks.assertCurrentUserManager).toHaveBeenCalledWith(mocks.prisma, session);
    expect(mocks.assertCurrentUserManager).toHaveBeenCalledBefore(mocks.prisma.user.create);
    const data = mocks.prisma.user.create.mock.calls[0]![0].data;
    expect(data.roles).toEqual({ create: { roleId: "role-admin" } });
    expect(data).not.toHaveProperty("teamMembership");
  });

  it("refuses to provision an administrator when the operator lost authorization", async () => {
    const { ForbiddenError } = await import("@/lib/errors");
    mocks.assertCurrentUserManager.mockRejectedValueOnce(new ForbiddenError());
    const res = await route.POST(post({ username: "ops2", password: "Secret123", account: { type: "admin" } }));
    expect(res.status).toBe(403);
    expect(mocks.prisma.user.create).not.toHaveBeenCalled();
    expect(mocks.auditUserAction).not.toHaveBeenCalled();
  });

  it("refuses a customer account for a deleted customer or an unknown template", async () => {
    mocks.prisma.$queryRaw.mockResolvedValueOnce([]);
    const deleted = await route.POST(post({ username: "bob", password: "Secret123", account: { type: "customer", teamId: "team-gone" } }));
    expect(deleted.status).toBe(404);

    mocks.prisma.$queryRaw.mockResolvedValueOnce([{ id: "team-a" }]).mockResolvedValueOnce([]);
    const unknown = await route.POST(post({ username: "bob", password: "Secret123", account: { type: "customer", teamId: "team-a", identityTemplateId: "missing" } }));
    expect(unknown.status).toBe(404);
    expect(mocks.prisma.user.create).not.toHaveBeenCalled();
  });

  it("requires an account type", async () => {
    const res = await route.POST(post({ username: "bob", password: "Secret123" }));
    expect(res.status).toBe(400);
    expect(mocks.prisma.user.create).not.toHaveBeenCalled();
  });

  it("scopes PATCH target lookup via assertUserInActorScope", async () => {
    mocks.prisma.user.findUnique.mockResolvedValue({
      id: "user1",
      username: "alice",
      status: "ACTIVE",
    });
    mocks.prisma.user.update.mockResolvedValue({ id: "user1", status: "DISABLED" });

    const req = new Request("http://local/api/users", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: "user1", action: "disable" }),
    });

    const res = await route.PATCH(req);
    expect(res.status).toBe(200);
    expect(mocks.assertUserInActorScope).toHaveBeenCalledWith(session, "user1", mocks.prisma);
    // Disabling also advances the session epoch so the account's old sessions stay dead after re-enabling.
    expect(mocks.assertAdminAccessMayBeRemoved).toHaveBeenCalledWith("user1", mocks.prisma);
    expect(mocks.assertAdminAccessMayBeRemoved).toHaveBeenCalledBefore(mocks.prisma.user.update);
    expect(mocks.prisma.user.update).toHaveBeenCalledWith({
      where: { id: "user1" },
      data: { status: "DISABLED", sessionEpoch: { increment: 1 }, apiTokens: { updateMany: { where: { revokedAt: null }, data: { revokedAt: expect.any(Date) } } } },
    });
  });

  it("files user-management audit rows under the target's customer, not the acting administrator's selected one", async () => {
    mocks.prisma.user.findUnique.mockResolvedValue({
      id: "user1",
      username: "alice",
      status: "ACTIVE",
      teamMembership: { teamId: "team_of_alice" },
    });
    mocks.prisma.user.update.mockResolvedValue({ id: "user1" });

    for (const action of ["disable", "enable"]) {
      const res = await route.PATCH(new Request("http://local/api/users", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId: "user1", action }),
      }));
      expect(res.status).toBe(200);
    }
    for (const action of ["user.disable", "user.enable"]) {
      expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action, teamId: "team_of_alice" }), mocks.prisma);
    }
  });

  it("returns 404 when PATCH target is outside actor team scope", async () => {
    const { NotFoundError } = await import("@/lib/errors");
    mocks.assertUserInActorScope.mockRejectedValueOnce(new NotFoundError("User not found"));

    const req = new Request("http://local/api/users", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: "foreign", action: "disable" }),
    });

    const res = await route.PATCH(req);
    expect(res.status).toBe(404);
    expect(mocks.prisma.user.findUnique).not.toHaveBeenCalled();
    expect(mocks.prisma.user.update).not.toHaveBeenCalled();
  });

  it("rejects a PATCH that carries no action instead of reporting success", async () => {
    mocks.prisma.user.findUnique.mockResolvedValue({ id: "user1", username: "alice", status: "ACTIVE" });
    // {userId, newPassword} passes the schema but matches no branch: the old code
    // answered 200 {success:true} while leaving the password untouched.
    const res = await route.PATCH(new Request("http://local/api/users", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: "user1", newPassword: "Secret123" }),
    }));
    expect(res.status).toBe(400);
    expect(mocks.prisma.user.update).not.toHaveBeenCalled();
  });

  it("resets a password and forces a change on next sign-in", async () => {
    mocks.prisma.user.findUnique.mockResolvedValue({ id: "user1", username: "alice", status: "ACTIVE" });
    mocks.prisma.user.update.mockResolvedValue({ id: "user1" });
    const res = await route.PATCH(new Request("http://local/api/users", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: "user1", action: "reset_password", newPassword: "Secret123" }),
    }));
    expect(res.status).toBe(200);
    expect(mocks.prisma.user.update).toHaveBeenCalledWith({
      where: { id: "user1" },
      data: {
        passwordHash: "hashed-password",
        mustChangePassword: true,
        sessionEpoch: { increment: 1 },
        apiTokens: { updateMany: { where: { revokedAt: null }, data: { revokedAt: expect.any(Date) } } },
      },
    });
  });

  it("keeps a disabled account disabled when its password is reset", async () => {
    // Sign-in refuses only DISABLED: setting the pending status here let the
    // user log in with the password an administrator had just set.
    mocks.prisma.user.findUnique.mockResolvedValue({ id: "user1", username: "alice", status: "DISABLED" });
    mocks.prisma.user.update.mockResolvedValue({ id: "user1" });
    const res = await route.PATCH(new Request("http://local/api/users", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: "user1", action: "reset_password", newPassword: "Secret123" }),
    }));
    expect(res.status).toBe(200);
    expect(mocks.prisma.user.update).toHaveBeenCalledWith({
      where: { id: "user1" },
      data: { passwordHash: "hashed-password", mustChangePassword: true, sessionEpoch: { increment: 1 }, apiTokens: { updateMany: { where: { revokedAt: null }, data: { revokedAt: expect.any(Date) } } } },
    });
  });

  describe("reset_2fa (S2-P1-4)", () => {
    const reset = (userId = "user1") => route.PATCH(new Request("http://local/api/users", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId, action: "reset_2fa" }),
    }));

    it("clears the second factor, ends the account's sessions and writes a WARNING audit entry", async () => {
      mocks.prisma.user.findUnique.mockResolvedValue({ username: "alice", twoFactorEnabled: true, teamMembership: { teamId: "team-b" } });
      mocks.prisma.user.update.mockResolvedValue({ id: "user1" });
      const res = await reset();
      expect(res.status).toBe(200);
      expect(mocks.assertUserInActorScope).toHaveBeenCalledWith(session, "user1", mocks.prisma);
      const update = mocks.prisma.user.update.mock.calls[0]![0] as { where: unknown; data: Record<string, unknown> };
      expect(update.where).toEqual({ id: "user1" });
      expect(update.data).toMatchObject({ twoFactorEnabled: false, twoFactorSecret: null, lastAcceptedTotpStep: null, sessionEpoch: { increment: 1 } });
      // Recovery codes go with the secret (Prisma's database NULL, not a JSON null).
      expect(update.data.twoFactorRecoveryCodes).toBeDefined();
      expect(update.data.twoFactorRecoveryCodes).not.toBeNull();
      // Account recovery leaves the owner's API tokens alone, unlike a disable or a password reset.
      expect(update.data).not.toHaveProperty("apiTokens");
      expect(mocks.writeAuditLog).toHaveBeenCalledWith({
        actorType: "USER", actorId: "admin1", teamId: "team-b", action: "user.two_factor_reset", severity: "WARNING",
        detail: { targetUsername: "alice" },
      }, mocks.prisma);
    });

    it("is for platform administrators only, whatever user:manage a customer account holds", async () => {
      mocks.isGlobalTeamManager.mockReturnValue(false);
      mocks.prisma.user.findUnique.mockResolvedValue({ username: "alice", twoFactorEnabled: true, teamMembership: { teamId: "team-a" } });
      const res = await reset();
      expect(res.status).toBe(403);
      expect(mocks.prisma.user.update).not.toHaveBeenCalled();
      expect(mocks.writeAuditLog).not.toHaveBeenCalled();
    });

    it("does not let an administrator skip the code on their own account", async () => {
      const res = await reset("admin1");
      expect(res.status).toBe(400);
      expect(mocks.prisma.user.update).not.toHaveBeenCalled();
    });

    it("refuses an account without two-factor, and one outside the administrator's scope", async () => {
      mocks.prisma.user.findUnique.mockResolvedValue({ username: "alice", twoFactorEnabled: false, teamMembership: null });
      expect((await reset()).status).toBe(400);
      expect(mocks.prisma.user.update).not.toHaveBeenCalled();

      const { NotFoundError } = await import("@/lib/errors");
      mocks.assertUserInActorScope.mockRejectedValueOnce(new NotFoundError("User not found"));
      expect((await reset()).status).toBe(404);
      expect(mocks.prisma.user.update).not.toHaveBeenCalled();
    });

    it("tells only platform administrators which accounts have two-factor on", async () => {
      const row = {
        id: "user1", username: "alice", displayName: null, status: "ACTIVE", mustChangePassword: false, twoFactorEnabled: true,
        createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01"), roles: [], teamMembership: null,
      };
      mocks.prisma.user.findMany.mockResolvedValue([row]);
      mocks.prisma.user.count.mockResolvedValue(1);
      expect((await (await route.GET(new Request("http://local/api/users"))).json()).users[0].twoFactorEnabled).toBe(true);
      mocks.isGlobalTeamManager.mockReturnValue(false);
      expect((await (await route.GET(new Request("http://local/api/users"))).json()).users[0]).not.toHaveProperty("twoFactorEnabled");
    });
  });

  it("rejects legacy role assignment PATCHes before mutating roles", async () => {
    mocks.prisma.user.findUnique.mockResolvedValue({ id: "user1", username: "alice", status: "ACTIVE" });
    const res = await route.PATCH(new Request("http://local/api/users", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: "user1", roleKeys: ["admin"] }),
    }));
    expect(res.status).toBe(400);
    expect(mocks.prisma.userRole.deleteMany).not.toHaveBeenCalled();
  });
});
