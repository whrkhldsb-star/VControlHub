// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { summarizeRecentFailures } from "../recent-failures";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("how far the dashboard's failure check looks", () => {
  const team = randomUUID();
  const userId = randomUUID();
  const serverId = randomUUID();
  // A customer member who started these syncs: its view holds only its own customer's rows.
  const member = {
    userId, roles: [], currentTeamId: team, permissions: ["server:read", "server:ssh", "storage:read", "task:read"],
  } as unknown as TeamSession;
  const now = new Date();
  const window = { gte: new Date(now.getTime() - 3_600_000), lte: new Date(now.getTime() + 1_000) };
  const syncId = (i: number) => `${team}-sync-${i}`;

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id: team, name: team, slug: team } });
    await prisma.user.create({ data: { id: userId, username: userId, passwordHash: "invalid", mustChangePassword: false } });
    await prisma.server.create({ data: { id: serverId, teamId: team, name: "limit", host: "93.184.216.204", port: 22, username: "root", tags: [] } });
    // Five failed syncs, a minute apart, the newest first.
    await prisma.syncJob.createMany({ data: Array.from({ length: 5 }, (_, i) => ({
      id: syncId(i), teamId: team, createdBy: userId, name: `limit-${i}`, sourceServerId: serverId, sourcePath: "/a",
      targetServerId: serverId, targetPath: "/b", status: "ERROR" as const, updatedAt: new Date(now.getTime() - (i + 1) * 60_000),
    })) });
  });

  afterAll(async () => {
    await prisma.syncJob.deleteMany({ where: { teamId: team } });
    await prisma.server.deleteMany({ where: { teamId: team } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.team.deleteMany({ where: { id: team } });
    await prisma.$disconnect();
  });

  it("counts every failure while the candidates fit within the limit", async () => {
    const summary = await summarizeRecentFailures(member, window, { candidateLimit: 10 });
    expect(summary).toMatchObject({ count: 5, complete: true, latest: { id: syncId(0), source: "sync" } });
  });

  it("decides only the newest candidates past the limit and says the count is a lower bound", async () => {
    const summary = await summarizeRecentFailures(member, window, { candidateLimit: 3 });
    expect(summary).toMatchObject({ count: 3, complete: false, latest: { id: syncId(0), source: "sync" } });
  });
});
