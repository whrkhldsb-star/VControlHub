// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { dockerTargetGap, listDockerReadTargets } from "@/lib/docker/service";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

/**
 * A customer account without a Docker target is told what is missing: an enabled Linux server among the servers it
 * may see (granting access would not help), or access to the Linux servers it does see.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("why an account has no Docker target", () => {
  const prefix = `docker-gap-${randomUUID().slice(0, 8)}`;
  const team = { windows: `${prefix}-windows`, narrowed: `${prefix}-narrowed` };
  const user = { windows: `${prefix}-windows-ops`, narrowed: `${prefix}-narrowed-ops` };
  const server = {
    rdp: `${prefix}-rdp`,
    disabledLinux: `${prefix}-disabled-linux`,
    hiddenLinux: `${prefix}-hidden-linux`,
    linux: `${prefix}-linux`,
  };
  const member = (userId: string, currentTeamId: string): TeamSession => ({ userId, roles: ["operator"], currentTeamId });

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.createMany({ data: Object.values(team).map(id => ({ id, slug: id, name: id })) });
    await prisma.user.createMany({ data: Object.values(user).map(id => ({
      id, username: id, passwordHash: "not-a-login-hash", status: "ACTIVE" as const, mustChangePassword: false,
    })) });
    const base = { port: 22, username: "root", tags: [], origin: "PLATFORM" as const };
    await prisma.server.createMany({ data: [
      { ...base, id: server.rdp, name: server.rdp, host: "rdp.invalid", teamId: team.windows, operatingSystem: "WINDOWS" },
      { ...base, id: server.disabledLinux, name: server.disabledLinux, host: "off.invalid", teamId: team.windows, enabled: false },
      // Hidden from the member: as far as it can tell, the customer has no Linux server.
      { ...base, id: server.hiddenLinux, name: server.hiddenLinux, host: "hidden.invalid", teamId: team.windows },
      { ...base, id: server.linux, name: server.linux, host: "linux.invalid", teamId: team.narrowed },
    ] });
    await prisma.userServerAccess.createMany({ data: [
      { userId: user.windows, serverId: server.hiddenLinux },
      { userId: user.narrowed, serverId: server.linux, canRead: true },
    ] });
  });

  afterAll(async () => {
    await prisma.server.deleteMany({ where: { id: { in: Object.values(server) } } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(user) } } });
    await prisma.team.deleteMany({ where: { id: { in: Object.values(team) } } });
    await prisma.$disconnect();
  });

  it("[U5-12] says the customer lacks an enabled Linux server when the account sees only Windows and disabled ones", async () => {
    const session = member(user.windows, team.windows);
    expect(await listDockerReadTargets(session)).toEqual([]);
    expect(await dockerTargetGap(session)).toBe("noLinux");
  });

  it("[U5-12] says access is missing when the account sees a Linux server it may not connect to", async () => {
    const session = member(user.narrowed, team.narrowed);
    expect(await listDockerReadTargets(session)).toEqual([]);
    expect(await dockerTargetGap(session)).toBe("noAccess");
  });
});
