// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Prisma } from "@prisma/client";
import {
  rawServerProfileScope, rawServerScope, serverProfileTeamWhere, serverTeamWhere, type TeamSession,
} from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

/**
 * Count-and-page queries scope servers in SQL and hydrate the page through Prisma. The two forms of one scope
 * must select the same servers for every kind of session, or a list counts rows it then cannot show.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("a server scope selects the same servers in SQL and through Prisma", () => {
  const prefix = `scope-parity-${randomUUID().slice(0, 8)}`;
  const team = { a: `${prefix}-a`, b: `${prefix}-b`, archived: `${prefix}-archived` };
  const user = { admin: `${prefix}-admin`, memberA: `${prefix}-member-a`, memberB: `${prefix}-member-b` };
  const server = {
    added: `${prefix}-a-added`,
    assigned: `${prefix}-a-assigned`,
    readOnly: `${prefix}-a-read-only`,
    manageOnly: `${prefix}-a-manage-only`,
    other: `${prefix}-b-added`,
    archived: `${prefix}-archived-added`,
    unowned: `${prefix}-unowned`,
  };
  const all = Object.values(server);

  const sessions: Record<string, TeamSession> = {
    "administrator, all customers": { userId: user.admin, roles: ["admin"], currentTeamId: null },
    "administrator, customer A": { userId: user.admin, roles: ["admin"], currentTeamId: team.a },
    "administrator, archived customer": { userId: user.admin, roles: ["admin"], currentTeamId: team.archived },
    "member of A": { userId: user.memberA, roles: ["operator"], currentTeamId: team.a },
    "member of B": { userId: user.memberB, roles: ["operator"], currentTeamId: team.b },
    "account without a customer": { userId: user.memberA, roles: ["operator"], currentTeamId: null },
  };

  const throughPrisma = async (where: Record<string, unknown>) =>
    (await prisma.server.findMany({ where: { AND: [{ id: { in: all } }, where] }, select: { id: true }, orderBy: { id: "asc" } })).map(row => row.id);
  const throughSql = async (scope: Prisma.Sql) =>
    (await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT s.id FROM servers s
      WHERE s.id IN (${Prisma.join(all)}) AND ${scope} ORDER BY s.id ASC`)).map(row => row.id);

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.createMany({ data: [
      { id: team.a, slug: team.a, name: team.a },
      { id: team.b, slug: team.b, name: team.b },
      { id: team.archived, slug: team.archived, name: team.archived, deletedAt: new Date() },
    ] });
    await prisma.user.createMany({ data: Object.values(user).map(id => ({
      id, username: id, passwordHash: "not-a-login-hash", status: "ACTIVE" as const, mustChangePassword: false,
    })) });
    const base = { port: 22, username: "root", tags: [] };
    await prisma.server.createMany({ data: [
      { ...base, id: server.added, name: server.added, host: "added.invalid", teamId: team.a, origin: "CUSTOMER" },
      { ...base, id: server.assigned, name: server.assigned, host: "assigned.invalid", teamId: team.a, origin: "PLATFORM" },
      { ...base, id: server.readOnly, name: server.readOnly, host: "read-only.invalid", teamId: team.a, origin: "CUSTOMER" },
      { ...base, id: server.manageOnly, name: server.manageOnly, host: "manage-only.invalid", teamId: team.a, origin: "CUSTOMER" },
      { ...base, id: server.other, name: server.other, host: "other.invalid", teamId: team.b, origin: "CUSTOMER" },
      { ...base, id: server.archived, name: server.archived, host: "archived.invalid", teamId: team.archived, origin: "CUSTOMER" },
      { ...base, id: server.unowned, name: server.unowned, host: "unowned.invalid", teamId: null, origin: "PLATFORM" },
    ] });
    await prisma.userServerAccess.createMany({ data: [
      { userId: user.memberA, serverId: server.readOnly, canRead: true },
      { userId: user.memberA, serverId: server.manageOnly, canManage: true },
      // Another account's override never narrows this member's inherited access.
      { userId: user.memberB, serverId: server.added },
    ] });
  });

  afterAll(async () => {
    await prisma.server.deleteMany({ where: { id: { in: all } } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(user) } } });
    await prisma.team.deleteMany({ where: { id: { in: Object.values(team) } } });
    await prisma.$disconnect();
  });

  it.each(Object.keys(sessions))("%s", async (name) => {
    const session = sessions[name]!;
    for (const [capability, column] of [["read", "canRead"], ["connect", "canConnect"], ["manage", "canManage"]] as const) {
      expect(await throughSql(rawServerScope(session, column)), capability).toEqual(await throughPrisma(serverTeamWhere(session, capability)));
    }
    expect(await throughSql(rawServerProfileScope(session)), "profile").toEqual(await throughPrisma(serverProfileTeamWhere(session)));
  });

  it("tells the cases of the matrix apart", async () => {
    const member = sessions["member of A"]!;
    expect(await throughSql(rawServerScope(member, "canRead"))).toEqual([server.added, server.assigned, server.readOnly].sort());
    expect(await throughSql(rawServerScope(member, "canManage"))).toEqual([server.added, server.assigned, server.manageOnly].sort());
    // A customer account changes only the profiles its customer added.
    expect(await throughSql(rawServerProfileScope(member))).toEqual([server.added, server.manageOnly].sort());
    expect(await throughSql(rawServerProfileScope(sessions["administrator, customer A"]!)))
      .toEqual([server.added, server.assigned, server.manageOnly, server.readOnly].sort());
    expect(await throughSql(rawServerProfileScope(sessions["administrator, all customers"]!)))
      .toEqual([server.added, server.assigned, server.manageOnly, server.other, server.readOnly, server.unowned].sort());
    expect(await throughSql(rawServerProfileScope(sessions["account without a customer"]!))).toEqual([]);
  });
});
