// @vitest-environment node
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSessionToken, verifySessionToken } from "@/lib/auth/session";
import { verifyApiToken } from "@/lib/auth/api-token-verification";
import { prisma } from "@/lib/db";
import { AuthError, ForbiddenError } from "@/lib/errors";
import { createApiToken, listApiTokenPage, revokeApiToken } from "../service";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("API token issuance during revocation (PostgreSQL)", () => {
  const id = `token-race-${randomUUID()}`;
  const roleKeyAdmin = id + "-key-admin";
  const roleGrantAdmin = id + "-grant-admin";
  const pagingOwner = id + "-paging";
  const movingOwner = id + "-moving";
  const nextTeam = id + "-next";
  const fixtureRoleId = id + "-role";
  let adminRoleId: string;
  const grants = ["api-token:manage", "storage:read"];
  let ready = false;
  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.$transaction(async tx => {
      const role = await tx.role.upsert({
        where: { key: "admin" }, update: {}, create: { id: fixtureRoleId, key: "admin", name: "Administrator" },
      });
      adminRoleId = role.id;
      for (const adminId of [roleKeyAdmin, roleGrantAdmin]) {
        await tx.user.create({ data: {
          id: adminId, username: adminId, passwordHash: "test", status: "ACTIVE", mustChangePassword: false,
          roles: { create: { roleId: role.id } },
        } });
      }
      await tx.team.createMany({ data: [id, nextTeam].map(key => ({ id: key, name: key, slug: key })) });
      await tx.identityTemplate.create({ data: { id, name: id, permissions: grants } });
      for (const owner of [id, pagingOwner, movingOwner]) {
        await tx.user.create({ data: {
          id: owner, username: owner, status: "ACTIVE", passwordHash: "test", mustChangePassword: false,
          teamMembership: { create: { teamId: id, identityTemplateId: id } },
        } });
      }
    });
    ready = true;
  });
  beforeEach(async () => {
    await prisma.teamMember.update({ where: { userId: movingOwner }, data: { teamId: id } });
    await prisma.team.update({ where: { id }, data: { deletedAt: null } });
    await prisma.identityTemplate.update({ where: { id }, data: { permissions: grants } });
  });
  afterAll(async () => {
    if (ready) {
      await prisma.auditLog.deleteMany({ where: { actorId: { in: [id, movingOwner, pagingOwner] } } });
      await prisma.user.deleteMany({ where: { id: { in: [id, roleKeyAdmin, roleGrantAdmin, pagingOwner, movingOwner] } } });
      await prisma.role.deleteMany({ where: { id: fixtureRoleId, users: { none: {} } } });
      await prisma.identityTemplate.delete({ where: { id } });
      await prisma.team.deleteMany({ where: { id: { in: [id, nextTeam] } } });
    }
  });

  async function holdRevocation(write: (tx: Prisma.TransactionClient) => Promise<unknown>) {
    const locked = Promise.withResolvers<number>();
    const commit = Promise.withResolvers<void>();
    const revocation = prisma.$transaction(async tx => {
      await write(tx);
      const [backend] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      locked.resolve(backend!.pid);
      await commit.promise;
    }, { timeout: 15_000 });
    const blocker = await Promise.race([locked.promise, revocation.then(() => { throw new Error("Expected pending revocation"); })]);
    return {
      blocker,
      release: async () => { commit.resolve(); await revocation; },
    };
  }

  async function waitForBlockedRequest(blocker: number) {
    await expect.poll(async () => {
      const [result] = await prisma.$queryRaw<Array<{ waiting: boolean }>>`
        SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE ${blocker}::int = ANY(pg_blocking_pids(pid))) AS waiting`;
      return result?.waiting;
    }, { timeout: 4_000 }).toBe(true);
  }

  it.each(["session", "template grant", "customer"])("waits for %s revocation and rejects the in-flight request", async (change) => {
    const session = await verifySessionToken(await createSessionToken({
      userId: id, username: id, currentTeamId: id, mustChangePassword: false, roles: [],
    }));
    const lock = await holdRevocation(async tx => {
      if (change === "session") {
        await tx.user.update({ where: { id }, data: { sessionEpoch: { increment: 1 } } });
      } else if (change === "template grant") {
        await tx.identityTemplate.update({ where: { id }, data: { permissions: ["api-token:manage"] } });
      } else {
        await tx.team.update({ where: { id }, data: { deletedAt: new Date() } });
      }
    });
    const issuance = createApiToken({ session, name: id, scopes: ["storage:read"] }).then(() => null, (error: unknown) => error);
    try {
      await waitForBlockedRequest(lock.blocker);
    } finally {
      await lock.release();
    }
    expect(await issuance).toBeInstanceOf(change === "session" ? AuthError : ForbiddenError);
    expect(await prisma.apiToken.count({ where: { createdBy: id } })).toBe(0);
  });

  it.each(["role key", "user role"])("holds the administrator grant while the %s is changing", async (change) => {
    const adminId = change === "role key" ? roleKeyAdmin : roleGrantAdmin;
    const session = await verifySessionToken(await createSessionToken({
      userId: adminId, username: adminId, currentTeamId: id, mustChangePassword: false, roles: ["admin"],
    }));
    const lock = await holdRevocation(async tx => {
      if (change === "role key") {
        // Keep other suites' admin role intact when this transaction commits.
        await tx.role.update({ where: { id: adminRoleId }, data: { key: fixtureRoleId } });
        await tx.role.update({ where: { id: adminRoleId }, data: { key: "admin" } });
      } else {
        await tx.userRole.delete({ where: { userId_roleId: { userId: adminId, roleId: adminRoleId } } });
      }
    });
    const issuance = createApiToken({ session, name: change, scopes: ["storage:read"] }).then(
      value => value.apiToken,
      (error: unknown) => error,
    );
    try {
      await waitForBlockedRequest(lock.blocker);
    } finally {
      await lock.release();
    }
    if (change === "role key") {
      expect(await issuance).toMatchObject({ name: change, teamId: id });
    } else {
      expect(await issuance).toBeInstanceOf(ForbiddenError);
      expect(await prisma.apiToken.count({ where: { createdBy: adminId, name: change } })).toBe(0);
    }
  });

  it("round trips the issued approval mode through PostgreSQL, token verification and the inventory", async () => {
    const session = await verifySessionToken(await createSessionToken({
      userId: roleKeyAdmin, username: roleKeyAdmin, currentTeamId: id, mustChangePassword: false, roles: ["admin"],
    }));
    const scopes = ["command:create", "command:execute"];
    for (const approvalMode of ["always", "high_risk", "never"] as const) {
      const { token, apiToken } = await createApiToken({ session, name: approvalMode, scopes, approvalMode });
      expect(apiToken.approvalMode).toBe(approvalMode);
      await expect(verifyApiToken(token)).resolves.toMatchObject({ tokenId: apiToken.id, approvalMode });
      const page = await listApiTokenPage(roleKeyAdmin, { pageSize: 10 });
      expect(page.tokens).toContainEqual(expect.objectContaining({ id: apiToken.id, approvalMode }));
    }
  });

  it("returns safe metadata with the first revocation timestamp when two revocations overlap", async () => {
    const session = await verifySessionToken(await createSessionToken({
      userId: id, username: id, currentTeamId: id, mustChangePassword: false, roles: [],
    }));
    const { apiToken } = await createApiToken({ session, name: id, scopes: ["storage:read"] });
    const firstRevocation = new Date("2026-01-01T00:00:00Z");
    const lock = await holdRevocation(tx => tx.apiToken.update({ where: { id: apiToken.id }, data: { revokedAt: firstRevocation } }));
    const duplicate = revokeApiToken({ userId: id, id: apiToken.id });
    try {
      await waitForBlockedRequest(lock.blocker);
    } finally {
      await lock.release();
    }
    const result = await duplicate;
    expect(result).toMatchObject({ id: apiToken.id, teamId: id, revokedAt: firstRevocation });
    expect(result).not.toHaveProperty("tokenHash");
    expect((await prisma.apiToken.findUniqueOrThrow({ where: { id: apiToken.id } })).revokedAt).toEqual(firstRevocation);
  });

  it("records one owner-scoped audit event for concurrent revocation and a later retry", async () => {
    const session = await verifySessionToken(await createSessionToken({
      userId: id, username: id, currentTeamId: id, mustChangePassword: false, roles: [],
    }));
    const { apiToken } = await createApiToken({ session, name: "concurrent revoke", scopes: ["storage:read"] });
    const revoke = () => revokeApiToken({ userId: id, id: apiToken.id });
    const [first, concurrent] = await Promise.all([revoke(), revoke()]);
    expect(first.revokedAt).toBeInstanceOf(Date);
    expect(concurrent.revokedAt).toEqual(first.revokedAt);
    expect((await revoke()).revokedAt).toEqual(first.revokedAt);
    expect(await prisma.auditLog.count({ where: {
      actorId: id, teamId: id, action: "api_token.revoke", detail: { path: ["tokenId"], equals: apiToken.id },
    } })).toBe(1);
  });

  it("pages past expired and revoked tokens and counts only the requested owner's active tokens", async () => {
    const owner = pagingOwner;
    const createdAt = new Date("2025-01-01T00:00:00Z");
    const token = (index: number) => ({
      id: owner + "-" + index, name: "fixture", tokenHash: owner + "-" + index, createdBy: owner,
      teamId: id, scopes: ["read"], tokenPrefix: "fixture", tokenSuffix: "fixture", createdAt,
    });
    const active = { ...token(0), createdAt: new Date(0) };
    await prisma.apiToken.createMany({ data: [
      active,
      ...Array.from({ length: 200 }, (_, index) => ({
        ...token(index + 1), ...(index % 2 ? { revokedAt: createdAt } : { expiresAt: createdAt }),
      })),
    ] });
    const first = await listApiTokenPage(owner, { pageSize: 200 });
    expect(first).toMatchObject({ total: 201, totalTokens: 201, activeTokens: 1 });
    expect(first.tokens).toHaveLength(200);
    const last = await listApiTokenPage(owner, { pageSize: 200, cursor: first.nextCursor! });
    expect(last).toMatchObject({ total: 201, nextCursor: null, tokens: [{ id: active.id, approvalMode: "high_risk" }] });
    expect(await listApiTokenPage(owner, { pageSize: 1, status: "active" }))
      .toMatchObject({ total: 1, totalTokens: 201, activeTokens: 1, nextCursor: null, tokens: [{ id: active.id }] });
    for (const status of ["expired", "revoked"] as const) {
      const filtered = await listApiTokenPage(owner, { pageSize: 1, status });
      expect(filtered).toMatchObject({ total: 100, totalTokens: 201, activeTokens: 1, nextCursor: expect.stringMatching(/^v1\./) });
      expect(filtered.tokens).toHaveLength(1);
    }
  });

  it("continues after a revoked or deleted boundary without skipping another active token", async () => {
    await prisma.apiToken.createMany({ data: ["a", "b", "c"].map(key => ({
      id: movingOwner + key, name: key, createdBy: movingOwner, teamId: id, scopes: ["read"],
      tokenHash: movingOwner + key, tokenPrefix: key, tokenSuffix: key, createdAt: new Date(0),
    })) });
    const first = await listApiTokenPage(movingOwner, { status: "active", pageSize: 1 });
    expect(first.tokens[0]?.name).toBe("c");
    await revokeApiToken({ userId: movingOwner, id: first.tokens[0]!.id });
    const next = await listApiTokenPage(movingOwner, { status: "active", pageSize: 1, cursor: first.nextCursor! });
    expect(next.tokens[0]?.name).toBe("b");
    await prisma.apiToken.delete({ where: { id: next.tokens[0]!.id } });
    const last = await listApiTokenPage(movingOwner, { status: "active", pageSize: 1, cursor: next.nextCursor! });
    expect(last).toMatchObject({ tokens: [{ name: "a" }], nextCursor: null, activeTokens: 1 });
  });

  it("keeps historical tokens revocable without resolving the former customer's current profile", async () => {
    const old = await prisma.apiToken.create({ data: {
      name: "before move", createdBy: movingOwner, teamId: id, scopes: ["read"],
      tokenHash: randomUUID(), tokenPrefix: "fixture", tokenSuffix: "fixture",
    } });
    const legacy = await prisma.apiToken.create({ data: {
      name: "legacy without customer", createdBy: movingOwner, teamId: null, scopes: ["read"],
      tokenHash: randomUUID(), tokenPrefix: "fixture", tokenSuffix: "fixture", revokedAt: new Date(0),
    } });
    await prisma.teamMember.update({ where: { userId: movingOwner }, data: { teamId: nextTeam } });
    await prisma.team.update({ where: { id }, data: { name: "renamed after transfer" } });
    const page = await listApiTokenPage(movingOwner, { status: "unbound", pageSize: 10 });
    expect(page.tokens).toContainEqual(expect.objectContaining({ id: old.id, team: null }));
    const revoked = await listApiTokenPage(movingOwner, { status: "revoked", pageSize: 10 });
    expect(revoked.tokens).toContainEqual(expect.objectContaining({ id: legacy.id, team: null }));
    expect(await revokeApiToken({ userId: movingOwner, id: legacy.id })).toMatchObject({ revokedAt: new Date(0), team: null });
    expect(page.activeTokens).toBe(0);
    expect((await listApiTokenPage(movingOwner, { status: "active", pageSize: 10 })).tokens).toEqual([]);
    expect(await revokeApiToken({ userId: movingOwner, id: old.id })).toMatchObject({ revokedAt: expect.any(Date), team: null });
  });
});
