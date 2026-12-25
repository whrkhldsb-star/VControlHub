// @vitest-environment node
/**
 * Six places read what an account is and may do: the session of each request, the owner of a token or a background
 * job, the password login, the second-factor login, the issue of an API token and the permissions page. Each fetches
 * the rows its own way and asks accountAccess; for the same account they give the same answer.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApiToken } from "@/lib/api-token/service";
import { prisma } from "@/lib/db";
import { getUserPermissions } from "@/lib/user/permissions";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { customerPermissions } from "../identity-templates";
import { loadApiTokenOwnerSession } from "../owner-session";
import { hashPassword } from "../password";
import { ALL_PERMISSIONS } from "../rbac";
import { authenticateUser } from "../service";
import * as sessions from "../session";
import { completeTwoFactorLogin } from "../two-factor-login";
import { sealTwoFactorSecret } from "../two-factor-secret";

// Which code the clock accepts is covered elsewhere; here every code is right.
vi.mock("otplib", () => ({ verify: async () => ({ valid: true, timeStep: 12345678 }) }));

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("what an account is and may do (PostgreSQL)", () => {
  const key = (name: string) => `access-${name}-${randomUUID().slice(0, 8)}`;
  const live = key("live"), archived = key("archived"), template = key("template");
  const granted = ["server:read", "api-token:manage"];
  const password = "account access fixture";
  const customer = (teamId: string | null) => ({ roles: [], currentTeamId: teamId, permissions: teamId ? customerPermissions(granted) : ["user:read"] });
  const admin = (teamId: string | null) => ({ roles: ["admin"], currentTeamId: teamId, permissions: ALL_PERMISSIONS });
  const cases = [
    { name: "a member of an archived customer", roleKeys: [], memberOf: archived, selected: null, expected: customer(null), mayIssueToken: false },
    { name: "an administrator with a membership", roleKeys: ["admin"], memberOf: live, selected: live, expected: admin(live), mayIssueToken: true },
    { name: "an account without a membership", roleKeys: [], memberOf: null, selected: null, expected: customer(null), mayIssueToken: false },
    { name: "a customer holding an old role key", roleKeys: ["operator"], memberOf: live, selected: null, expected: customer(live), mayIssueToken: true },
    { name: "an administrator whose selected customer is archived", roleKeys: ["admin"], memberOf: null, selected: archived, expected: admin(null), mayIssueToken: false },
  ];

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.createMany({ data: [{ id: live, name: live, slug: live }, { id: archived, name: archived, slug: archived, deletedAt: new Date() }] });
    await prisma.identityTemplate.create({ data: { id: template, name: template, permissions: granted } });
    for (const role of ["admin", "operator"]) await prisma.role.upsert({ where: { key: role }, create: { key: role, name: role }, update: {} });
  });

  it.each(cases)("all six places give $name the same answer", async ({ roleKeys, memberOf, selected, expected, mayIssueToken }) => {
    const userId = key("user");
    const roles = await prisma.role.findMany({ where: { key: { in: roleKeys } } });
    await prisma.user.create({ data: {
      id: userId, username: userId, passwordHash: await hashPassword(password), status: "ACTIVE", mustChangePassword: false,
      twoFactorEnabled: true, twoFactorSecret: sealTwoFactorSecret("JBSWY3DPEHPK3PXP"), currentTeamId: selected,
      roles: { create: roles.map((role) => ({ roleId: role.id })) },
      ...(memberOf && { teamMembership: { create: { teamId: memberOf, identityTemplateId: template } } }),
    } });
    const answer = (access: { roles: string[]; currentTeamId: string | null; permissions?: string[] }) =>
      ({ roles: access.roles, currentTeamId: access.currentTeamId, permissions: [...access.permissions ?? []].sort() });
    const sorted = { ...expected, permissions: [...expected.permissions].sort() };
    const cookie = { userId, username: userId, roles: [], mustChangePassword: false, currentTeamId: selected };

    const session = await sessions.verifySessionToken(await sessions.createSessionToken(cookie));
    expect(answer(session)).toEqual(sorted);
    expect(answer((await loadApiTokenOwnerSession(userId))!)).toEqual(sorted);
    expect(answer((await authenticateUser({ username: userId, password }))!)).toEqual(sorted);

    const minted = vi.spyOn(sessions, "createSessionToken");
    expect(await completeTwoFactorLogin(await sessions.createPending2faToken(cookie), "123456", "203.0.113.9")).toMatchObject({ ok: true });
    const secondFactor = minted.mock.calls[0]![0];
    minted.mockRestore();
    expect({ roles: secondFactor.roles, currentTeamId: secondFactor.currentTeamId }).toEqual({ roles: expected.roles, currentTeamId: expected.currentTeamId });

    const page = await getUserPermissions({ userId });
    expect("user" in page && page.user.effectivePermissions).toEqual(sorted.permissions);
    const issued = await createApiToken({ session, name: "fixture", scopes: ["server:read"] }).then(() => true, () => false);
    expect(issued).toBe(mayIssueToken);
  }, 30_000);
});
