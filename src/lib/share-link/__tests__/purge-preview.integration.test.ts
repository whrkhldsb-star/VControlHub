// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { previewInactiveSharePurge, purgeInactiveShareLinks } from "../service";
import type { TeamSession } from "@/lib/auth/team-scope";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("revision-bound inactive share purge", () => {
  const userId = randomUUID(), teams = [randomUUID(), randomUUID(), randomUUID()];
  const [a, b, archived] = teams as [string, string, string];
  const actor: TeamSession = { userId, roles: ["admin"], currentTeamId: null };
  const at = new Date("2020-01-01");
  const share = (teamId: string, suffix: string) => `${teamId}-${suffix}`;
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!);
    if (!/^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname) || !url.pathname.endsWith("_test")) throw new Error("requires a disposable local test database");
    await prisma.team.createMany({ data: teams.map(id => ({ id, name: id, slug: id, deletedAt: id === archived ? at : null })) });
    await prisma.storageNode.createMany({ data: teams.map(teamId => ({ id: teamId, teamId, name: "fixture", driver: "LOCAL", basePath: "/fixture" })) });
    await prisma.user.create({ data: { id: userId, username: userId, passwordHash: "fixture" } });
    for (const teamId of teams) for (const status of ["active", "expired", "revoked"]) {
      const id = share(teamId, status);
      await prisma.shareLink.create({ data: { id, teamId, createdBy: userId, storageNodeId: teamId, path: "private-path",
        tokenHash: randomUUID(), expiresAt: status === "expired" ? at : null, revokedAt: status === "revoked" ? at : null,
        accessLogs: { create: { action: "view", ip: "192.0.2.1" } } } });
    }
  });
  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { actorId: userId } });
    await prisma.storageNode.deleteMany({ where: { id: { in: teams } } });
    await prisma.team.deleteMany({ where: { id: { in: teams } } }); await prisma.user.deleteMany({ where: { id: userId } });
  });
  it("rejects changed log identities even at identical counts, a changed customer, and a missing all-customer acknowledgement", async () => {
    const scoped = { ...actor, currentTeamId: a };
    const first = await previewInactiveSharePurge(scoped, "revoked");
    expect(first).toMatchObject({ links: 1, logs: 1, customers: 1, teamName: a, allCustomers: false });
    await prisma.shareAccessLog.deleteMany({ where: { shareLinkId: share(a, "revoked") } });
    await prisma.shareAccessLog.create({ data: { shareLinkId: share(a, "revoked"), action: "view" } });
    await expect(purgeInactiveShareLinks(scoped, "revoked", first)).rejects.toMatchObject({ status: 409 });
    const fresh = await previewInactiveSharePurge(scoped, "revoked");
    await expect(purgeInactiveShareLinks({ ...actor, currentTeamId: b }, "revoked", fresh)).rejects.toMatchObject({ status: 409 });
    expect(await purgeInactiveShareLinks(scoped, "revoked", fresh)).toMatchObject({ deleted: 1 });
    const all = await previewInactiveSharePurge(actor, "inactive");
    // Do not admit deletion unless the complete all-customer set is precisely the fixture's.
    expect(all).toMatchObject({ links: 3, logs: 3, customers: 2, allCustomers: true });
    await expect(purgeInactiveShareLinks(actor, "inactive", { ...all, allCustomers: false })).rejects.toMatchObject({ status: 409 });
    expect(await purgeInactiveShareLinks(actor, "inactive", all)).toEqual({ deleted: 3, scope: "inactive" });
    expect(await prisma.shareAccessLog.count({ where: { shareLink: { storageNodeId: { in: teams } } } })).toBe(5);
    const audits = await prisma.auditLog.findMany({ where: { actorId: userId, action: "share-link.purge" } });
    expect(audits.map(row => row.teamId).sort()).toEqual([a, a, b].sort());
    expect(JSON.stringify(audits)).not.toMatch(/private-path|192\.0\.2\.1|tokenHash|passwordHash/);
  });
});
