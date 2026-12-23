// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { writeLatestMetrics } from "@/lib/public-status/latest-writer";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { getServerInventory } from "../inventory";

/**
 * The servers page counts the enabled servers by their stored verdict and filters the list by the same reading, in
 * one statement under the reader's scope: what a count says is what its filter lists, for every kind of reader.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("servers page counts and filters by stored verdict", () => {
  const prefix = `fleet-${randomUUID()}`;
  const teamA = `${prefix}-a`;
  const teamB = `${prefix}-b`;
  const member = `${prefix}-member`;
  const id = (name: string) => `${prefix}-${name}`;
  const now = new Date();
  const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.createMany({ data: [teamA, teamB].map((team) => ({ id: team, name: team, slug: team })) });
    await prisma.user.createMany({ data: [member, `${prefix}-owner`].map((user) => ({ id: user, username: user, passwordHash: "fixture-unused" })) });
    const server = (name: string, teamId: string, minutes: number, enabled = true) => ({
      id: id(name), name: id(name), host: `${name}.example.invalid`, port: 22, username: "fixture", connectionType: "PASSWORD" as const,
      password: "fixture-secret", origin: "CUSTOMER" as const, enabled, teamId, createdAt: minutesAgo(minutes),
    });
    await prisma.server.createMany({ data: [
      server("a-answers", teamA, 1), server("a-silent", teamA, 2), server("a-refuses", teamA, 3), server("a-never", teamA, 4),
      server("a-stale", teamA, 5), server("a-off", teamA, 6, false), server("a-taken", teamA, 7), server("b-silent", teamB, 8),
    ] });
    // The member lost "a-taken": an access row that does not grant reading narrows the customer's servers.
    await prisma.userServerAccess.create({ data: { userId: member, serverId: id("a-taken"), canRead: false } });
    const verdict = (name: string, online: boolean, offlineReason: "unreachable" | "collect_failed" | null, checkedAt = minutesAgo(1)) =>
      ({ serverId: id(name), checkedAt, online, offlineReason, intervalSeconds: 300 });
    await writeLatestMetrics([
      verdict("a-answers", true, null), verdict("a-silent", false, "unreachable"), verdict("a-refuses", false, "collect_failed"),
      verdict("a-stale", false, "unreachable", minutesAgo(16)), verdict("a-off", false, "unreachable"),
      verdict("a-taken", false, "unreachable"), verdict("b-silent", false, "unreachable"),
    ]);
  }, 30_000);
  afterAll(async () => {
    await prisma.server.deleteMany({ where: { id: { startsWith: prefix } } });
    await prisma.user.deleteMany({ where: { id: { in: [member, `${prefix}-owner`] } } });
    await prisma.team.deleteMany({ where: { id: { in: [teamA, teamB] } } });
    await prisma.$disconnect();
  });

  const listed = async (session: Parameters<typeof getServerInventory>[0], status: string) => {
    const result = await getServerInventory(session, { status });
    return { stats: result.stats, ids: result.servers.map((server) => server.id).filter((serverId) => serverId.startsWith(prefix)) };
  };

  it("agrees for an administrator who chose the customer", async () => {
    const admin = { userId: `${prefix}-admin`, roles: ["admin"] as ["admin"], currentTeamId: teamA };
    const { stats } = await listed(admin, "all");
    expect(stats).toMatchObject({ total: 7, online: 1, offline: 2, unmanageable: 1, unchecked: 2 });
    expect((await listed(admin, "offline")).ids).toEqual([id("a-silent"), id("a-taken")]);
    expect((await listed(admin, "unmanageable")).ids).toEqual([id("a-refuses")]);
    expect((await listed(admin, "unchecked")).ids).toEqual([id("a-never"), id("a-stale")]);
    expect((await listed(admin, "online")).ids).toEqual([id("a-answers")]);
    expect((await listed(admin, "disabled")).ids).toEqual([id("a-off")]);
    expect((await listed(admin, "enabled")).ids).toHaveLength(6);
  });

  it("agrees for a customer account, which never counts another customer's server", async () => {
    const customer = { userId: `${prefix}-owner`, roles: ["viewer"] as ["viewer"], currentTeamId: teamB };
    const { stats, ids } = await listed(customer, "offline");
    expect(stats).toMatchObject({ total: 1, online: 0, offline: 1, unmanageable: 0, unchecked: 0, matching: 1 });
    expect(ids).toEqual([id("b-silent")]);
  });

  it("agrees for a member a server was taken from: neither counted nor listed", async () => {
    const session = { userId: member, roles: ["viewer"] as ["viewer"], currentTeamId: teamA };
    const { stats, ids } = await listed(session, "offline");
    expect(stats).toMatchObject({ total: 6, online: 1, offline: 1, unmanageable: 1, unchecked: 2, matching: 1 });
    expect(ids).toEqual([id("a-silent")]);
  });
});
