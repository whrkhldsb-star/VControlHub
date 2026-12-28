import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodePageCursor } from "@/lib/http/page-cursor";
import { createSessionToken, verifySessionToken } from "@/lib/auth/session";
import { AuthError, ForbiddenError, ValidationError } from "@/lib/errors";

const { mockPrisma, tx } = vi.hoisted(() => ({
  mockPrisma: {
    $queryRaw: vi.fn(),
    $transaction: vi.fn(),
    apiToken: { count: vi.fn(), findMany: vi.fn(), update: vi.fn(), findUnique: vi.fn() },
    team: { findUnique: vi.fn() },
    user: { findUnique: vi.fn() },
    revokedSession: { findUnique: vi.fn(async () => null) },
  },
  tx: { $queryRaw: vi.fn(), user: { findUnique: vi.fn() }, apiToken: { create: vi.fn() }, revokedSession: { findUnique: vi.fn() } },
}));
vi.mock("@/lib/db", () => ({ prisma: mockPrisma }));
const { createApiToken, listApiTokenPage } = await import("./service");
const { hashApiToken, verifyApiToken } = await import("@/lib/auth/api-token-verification");

const ownerAtAuthentication = {
  id: "u1", username: "alice", roles: [], status: "ACTIVE", mustChangePassword: false,
  passwordHash: "credential", sessionEpoch: 3,
  teamMembership: {
    teamId: "team_1", team: { deletedAt: null },
    identityTemplate: { permissions: ["api-token:manage", "health:read"] },
  },
};
async function authenticate(selectedTeamId = "team_1") {
  const cookie = await createSessionToken({
    userId: "u1", username: "alice", roles: [], currentTeamId: selectedTeamId, mustChangePassword: false,
  });
  return verifySessionToken(cookie);
}

describe("api token service", () => {
  let liveTeam: boolean;
  let adminGrant: boolean;
  let memberTeamId: string | null;
  let templatePermissions: string[];
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("AUTH_SESSION_TTL_SECONDS", "3600");
    liveTeam = true;
    adminGrant = false;
    memberTeamId = "team_1";
    templatePermissions = ["api-token:manage", "health:read"];
    mockPrisma.user.findUnique.mockResolvedValue(ownerAtAuthentication);
    mockPrisma.$queryRaw.mockImplementation(async (_sql, inputs: string) => {
      const owner = await mockPrisma.user.findUnique();
      return (JSON.parse(inputs) as [string, string | null, string][]).map(([, selectedTeamId]) => ({ ...owner, roleKeys: owner.roles.map(({ role }: { role: { key: string } }) => role.key),
        memberTeamId: owner.teamMembership?.teamId ?? null, identityPermissions: owner.teamMembership?.identityTemplate.permissions ?? null,
        selectedTeamId, revoked: false }));
    });
    mockPrisma.$transaction.mockImplementation((operation) => operation(tx));
    tx.user.findUnique.mockResolvedValue(ownerAtAuthentication);
    tx.$queryRaw.mockImplementation((strings: TemplateStringsArray, ...values: string[]) => {
      const sql = strings.join("?");
      if (sql.includes("FROM teams")) return liveTeam ? [{ id: values[0] }] : [];
      if (sql.includes('FROM "User"')) return [{ id: values[0] }];
      if (sql.includes('FROM "UserRole"')) return adminGrant && values[0] === "u1" ? [{ id: "role_admin" }] : [];
      if (sql.includes("FROM team_members")) {
        return values[0] === "u1" && values[1] === memberTeamId ? [{ permissions: templatePermissions }] : [];
      }
      throw new Error("Unexpected query: " + sql);
    });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("locks the issuer and live grants before inserting the hash and returning plaintext once", async () => {
    tx.apiToken.create.mockImplementation(({ data }) => ({
      id: "tok1", name: data.name, tokenPrefix: data.tokenPrefix, tokenSuffix: data.tokenSuffix,
      scopes: data.scopes, teamId: data.teamId,
    }));
    const session = await authenticate();
    const result = await createApiToken({ session, name: "cli", scopes: [" health:read ", "health:read"] });
    expect(result.token).toMatch(/^whr_/);
    const { data, select } = tx.apiToken.create.mock.calls[0]![0];
    expect(data).toMatchObject({
      tokenHash: hashApiToken(result.token), tokenPrefix: result.token.slice(0, 8), tokenSuffix: result.token.slice(-6),
      scopes: ["health:read"], approvalMode: "high_risk", teamId: "team_1", createdBy: "u1",
    });
    expect(JSON.stringify(data)).not.toContain(result.token);
    expect(select).not.toHaveProperty("tokenHash");
    expect(select.approvalMode).toBe(true);
    expect(result.apiToken).not.toHaveProperty("tokenHash");
    const sql = tx.$queryRaw.mock.calls.map(([statement]) => statement.join("?").replace(/\s+/g, " ").trim());
    expect(sql[0]).toMatch(/FROM teams WHERE id = \? AND "deletedAt" IS NULL FOR SHARE/);
    expect(sql[1]).toMatch(/FROM "User" WHERE id = \? FOR UPDATE/);
    expect(tx.$queryRaw.mock.invocationCallOrder[1]).toBeLessThan(tx.user.findUnique.mock.invocationCallOrder[0]!);
    expect(sql[2]).toContain('FROM "UserRole" ur JOIN "Role" r ON r.id = ur."roleId"');
    expect(sql[2]).toContain(`WHERE ur."userId" = ? AND r.key = 'admin' FOR SHARE OF ur, r`);
    expect(sql[3]).toMatch(/member\."userId" = \? AND member\."teamId" = \? FOR SHARE OF member, template/);
    expect(tx.$queryRaw.mock.invocationCallOrder[3]).toBeLessThan(tx.apiToken.create.mock.invocationCallOrder[0]!);
  });

  it("rechecks full automation under the issuance locks, even if execution remains granted", async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ ...ownerAtAuthentication, roles: [{ role: { key: "admin" } }] });
    const session = await authenticate();
    const scopes = ["command:create", "command:execute"];
    adminGrant = true;
    tx.apiToken.create.mockImplementation(({ data }) => ({ approvalMode: data.approvalMode }));
    await expect(createApiToken({ session, name: "ops", scopes, approvalMode: "never" }))
      .resolves.toMatchObject({ apiToken: { approvalMode: "never" } });
    await expect(createApiToken({ session, name: "ops", scopes: ["command:create"], approvalMode: "never" }))
      .rejects.toBeInstanceOf(ForbiddenError);
    adminGrant = false;
    templatePermissions = ["api-token:manage", ...scopes, "ai:action:full-auto"];
    await expect(createApiToken({ session, name: "ops", scopes, approvalMode: "never" }))
      .rejects.toBeInstanceOf(ForbiddenError);
    await expect(createApiToken({ session, name: "ops", scopes, approvalMode: "always" }))
      .resolves.toMatchObject({ apiToken: { approvalMode: "always" } });
    expect(tx.apiToken.create).toHaveBeenCalledTimes(2);
  });

  it("rejects an unknown scope inside the transaction", async () => {
    const session = await authenticate();
    await expect(createApiToken({ session, name: "cli", scopes: ["read", "admin:everything"] })).rejects.toBeInstanceOf(ValidationError);
    expect(tx.apiToken.create).not.toHaveBeenCalled();
  });

  it.each([{ sessionEpoch: 4 }, { passwordHash: "replacement" }])("rejects a session invalidated after authentication: %o", async change => {
    const session = await authenticate();
    tx.user.findUnique.mockResolvedValue({ ...ownerAtAuthentication, ...change });
    await expect(createApiToken({ session, name: "cli" })).rejects.toBeInstanceOf(AuthError);
    expect(tx.apiToken.create).not.toHaveBeenCalled();
  });

  it.each([{ status: "DISABLED" }, { status: "PENDING_PASSWORD_RESET" }, { mustChangePassword: true }])(
    "rejects an account made unavailable after authentication: %o", async change => {
      const session = await authenticate();
      tx.user.findUnique.mockResolvedValue({ ...ownerAtAuthentication, ...change });
      await expect(createApiToken({ session, name: "cli" })).rejects.toBeInstanceOf(AuthError);
      expect(tx.apiToken.create).not.toHaveBeenCalled();
    },
  );

  it.each([
    { revoked: "issuance permission", remaining: ["health:read"] },
    { revoked: "requested scope", remaining: ["api-token:manage"] },
  ])("revalidates the $revoked after authentication", async ({ remaining }) => {
    const session = await authenticate();
    templatePermissions = remaining;
    await expect(createApiToken({ session, name: "cli", scopes: ["health:read"] })).rejects.toBeInstanceOf(ForbiddenError);
    expect(tx.apiToken.create).not.toHaveBeenCalled();
  });

  it("binds issuance to the verified session's live customer", async () => {
    const session = await authenticate();
    memberTeamId = "team_2";
    await expect(createApiToken({ session, name: "cli" })).rejects.toBeInstanceOf(ForbiddenError);
    memberTeamId = "team_1";
    liveTeam = false;
    await expect(createApiToken({ session, name: "cli" })).rejects.toBeInstanceOf(ForbiddenError);
    mockPrisma.user.findUnique.mockResolvedValue({ ...ownerAtAuthentication, teamMembership: null });
    const withoutCustomer = await authenticate();
    await expect(createApiToken({ session: withoutCustomer, name: "cli" })).rejects.toBeInstanceOf(ForbiddenError);
    expect(tx.apiToken.create).not.toHaveBeenCalled();
  });

  it("lets an administrator issue in the selected customer until the live admin role is removed", async () => {
    const admin = { ...ownerAtAuthentication, teamMembership: null, roles: [{ role: { key: "admin" } }] };
    mockPrisma.user.findUnique.mockResolvedValue(admin);
    mockPrisma.team.findUnique.mockResolvedValue({ id: "team_7", deletedAt: null });
    const session = await authenticate("team_7");
    adminGrant = true;
    tx.apiToken.create.mockResolvedValue({ id: "tok2" });
    await expect(createApiToken({ session, name: "ops" })).resolves.toMatchObject({ apiToken: { id: "tok2" } });
    adminGrant = false;
    await expect(createApiToken({ session, name: "ops" })).rejects.toBeInstanceOf(ForbiddenError);
    expect(tx.apiToken.create).toHaveBeenCalledTimes(1);
  });
  it("bounds token list hydration newest-first for growing token history", async () => {
    mockPrisma.apiToken.findMany.mockResolvedValue([]);
    mockPrisma.$transaction.mockImplementationOnce(run => run(mockPrisma));
    await listApiTokenPage("u1", { pageSize: 25 });
    expect(mockPrisma.apiToken.findMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.apiToken.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ createdBy: "u1" }),
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 26,
    }));
  });
  it("includes older credentials in the manager and pages active tokens within the owner", async () => {
    mockPrisma.$transaction.mockImplementationOnce(run => run(mockPrisma));
    const createdAt = new Date();
    const cursor = encodePageCursor({ createdAt, id: "cursor" });
    const row = { id: "older", createdAt };
    mockPrisma.apiToken.findMany.mockResolvedValueOnce([row, { id: "next" }]).mockResolvedValueOnce([]);
    mockPrisma.apiToken.count.mockResolvedValueOnce(250).mockResolvedValueOnce(201);
    expect(await listApiTokenPage("owner", { status: "active", cursor, pageSize: 1 })).toEqual({
      total: 201, totalTokens: 250, activeTokens: 201, nextCursor: encodePageCursor({ createdAt, id: row.id }), tokens: [{ ...row, team: null }],
    });
    expect(mockPrisma.apiToken.findMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
      take: 2, where: { createdBy: "owner", AND: [expect.objectContaining({ revokedAt: null }), {
        OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: "cursor" } }],
      }] },
    }));
  });
  it("rejects expired, revoked, or owner-disabled tokens", async () => {
    mockPrisma.apiToken.findUnique.mockResolvedValueOnce({ id: "t1", createdBy: "u1", scopes: ["read"], revokedAt: new Date(), expiresAt: null, creator: { id: "u1", status: "ACTIVE" } });
    await expect(verifyApiToken("whr_bad")).resolves.toBeNull();
    mockPrisma.apiToken.findUnique.mockResolvedValueOnce({ id: "t2", createdBy: "u1", scopes: ["read"], revokedAt: null, expiresAt: new Date("2020-01-01"), creator: { id: "u1", status: "ACTIVE" } });
    await expect(verifyApiToken("whr_bad2")).resolves.toBeNull();
    mockPrisma.apiToken.findUnique.mockResolvedValueOnce({ id: "t3", createdBy: "u1", scopes: ["read"], revokedAt: null, expiresAt: null, creator: { id: "u1", status: "DISABLED" } });
    await expect(verifyApiToken("whr_disabled")).resolves.toBeNull();
    expect(mockPrisma.apiToken.update).not.toHaveBeenCalled();
  });

  it("grants only scopes this build still issues, whatever the stored row says", async () => {
    mockPrisma.apiToken.findUnique.mockResolvedValueOnce({
      id: "t-legacy", createdBy: "u1", teamId: "team_1",
      scopes: ["read", "user:manage", "command:approve", "image:write", "*"],
      revokedAt: null, expiresAt: null, lastUsedAt: new Date(), creator: { id: "u1", status: "ACTIVE" },
    });
    await expect(verifyApiToken("whr_legacy")).resolves.toMatchObject({ scopes: ["read", "image:write"] });
  });

  it("throttles lastUsedAt writes when the token was used recently", async () => {
    const recent = new Date(Date.now() - 60_000);
    mockPrisma.apiToken.findUnique.mockResolvedValueOnce({
      id: "t-recent",
      createdBy: "u1",
      teamId: "team_1",
      scopes: ["read"],
      revokedAt: null,
      expiresAt: null,
      lastUsedAt: recent,
      creator: { id: "u1", status: "ACTIVE" },
    });
    await expect(verifyApiToken("whr_recent")).resolves.toEqual({
      userId: "u1",
      scopes: ["read"],
      approvalMode: "high_risk",
      tokenId: "t-recent",
      teamId: "team_1",
    });
    expect(mockPrisma.apiToken.update).not.toHaveBeenCalled();

    mockPrisma.apiToken.findUnique.mockResolvedValueOnce({
      id: "t-stale",
      createdBy: "u1",
      teamId: "team_1",
      scopes: ["read"],
      revokedAt: null,
      expiresAt: null,
      lastUsedAt: new Date(Date.now() - 10 * 60 * 1000),
      creator: { id: "u1", status: "ACTIVE" },
    });
    await expect(verifyApiToken("whr_stale")).resolves.toMatchObject({ tokenId: "t-stale" });
    expect(mockPrisma.apiToken.update).toHaveBeenCalledWith({
      where: { id: "t-stale" },
      data: { lastUsedAt: expect.any(Date) },
    });
  });
});
