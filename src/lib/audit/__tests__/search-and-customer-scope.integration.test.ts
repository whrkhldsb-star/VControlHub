// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { getAuditStats, listAuditLogs, prepareAuditExport } from "../service";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("audit search and customer scope in PostgreSQL", () => {
  const [teamA, teamB, userId] = [randomUUID(), randomUUID(), randomUUID()];
  const marker = "audit-scope-" + randomUUID().slice(0, 8);
  const reader = (overrides: Partial<SessionPayload>): SessionPayload => ({
    userId, username: userId, roles: ["admin"], currentTeamId: teamA, mustChangePassword: false, ...overrides,
  });
  const rows = [
    { teamId: teamA, action: "server.create", detail: { name: `${marker} billing_50%` } },
    // What the search would also match if its wildcards were not taken literally.
    { teamId: teamA, action: "server.create", detail: { name: `${marker} billingX50Y` } },
    { teamId: teamA, action: "storage.file_delete", detail: { name: marker, path: `/srv/o'brien\\logs` } },
    { teamId: teamA, action: "command.execute", actorType: "SYSTEM" as const, detail: { name: marker } },
    { teamId: teamA, action: "command.execute.failed", actorType: "SYSTEM" as const, detail: { name: marker } },
    { teamId: teamB, action: "server.create", detail: { name: `${marker} billing_50% elsewhere` } },
    { teamId: null, action: "system.export.full", actorType: "SYSTEM" as const, detail: { name: marker } },
  ];

  const label = (entry: { action: string; detail: Record<string, unknown> }) => `${entry.action} ${String(entry.detail.path ?? entry.detail.name)}`;
  const expected = (keep: (row: (typeof rows)[number]) => boolean) => rows.filter(keep).map(label).sort();

  /** What a reader finds, the same in the list, its count and the export. */
  async function seen(session: SessionPayload, search = marker) {
    const list = await listAuditLogs({ session, search, pageSize: 100 });
    const exported = await prepareAuditExport({ session, search });
    expect(exported.count).toBe(list.total);
    expect(list.total).toBe(list.logs.length);
    return list.logs.map(label).sort();
  }

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.createMany({ data: [teamA, teamB].map((id) => ({ id, name: id, slug: id })) });
    await prisma.user.create({ data: { id: userId, username: userId, passwordHash: "invalid", mustChangePassword: false } });
    await prisma.auditLog.createMany({ data: rows.map(({ actorType, ...row }) => ({
      ...row, actorType: actorType ?? "USER", actorId: actorType ? null : userId,
    })) });
  });

  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { OR: [{ teamId: { in: [teamA, teamB] } }, { action: "system.export.full", detail: { path: ["name"], equals: marker } }] } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.team.deleteMany({ where: { id: { in: [teamA, teamB] } } });
    await prisma.$disconnect();
  });

  it("takes wildcards, a quote and a backslash in a search as text, in the list, the count and the export", async () => {
    expect(await seen(reader({}), "BILLING_50%")).toEqual([`server.create ${marker} billing_50%`]);
    expect(await seen(reader({}), "o'brien\\")).toEqual(["storage.file_delete /srv/o'brien\\logs"]);
  });

  it("finds system entries by the actor type's name, and only by the exact name", async () => {
    const system = await listAuditLogs({ session: reader({}), search: "system", pageSize: 100 });
    expect(system.logs.filter((log) => log.detail.name === marker).map((log) => log.action).sort())
      .toEqual(["command.execute", "command.execute.failed"]);
    expect((await listAuditLogs({ session: reader({}), search: "systems" })).total).toBe(0);
  });

  it("keeps each reader to its customer: the selected one, all of them, or the account's own", async () => {
    expect(await seen(reader({}))).toEqual(expected((row) => row.teamId === teamA));
    expect(await seen(reader({ currentTeamId: null }))).toEqual(expected(() => true));
    const member = reader({ roles: [], permissions: ["audit:read"] });
    expect(await seen(member)).toEqual(expected((row) => row.teamId === teamA));
    expect((await getAuditStats(member)).total).toBe(5);
    expect(await seen({ ...member, currentTeamId: null })).toEqual([]);
  });

  it("[F-14] files execution outcomes under the command execution family, and counts a command as high-risk by its own risk", async () => {
    const family = await listAuditLogs({ session: reader({}), action: "command.execute" });
    expect(family.logs.map((log) => log.action).sort()).toEqual(["command.execute", "command.execute.failed"]);
    // uptime and rm -rf: a submission's record is as grave as its command, and only the grave ones count.
    await prisma.auditLog.createMany({ data: [
      { teamId: teamA, actorType: "USER", actorId: userId, action: "command.submit", severity: "INFO", detail: { command: "uptime" } },
      { teamId: teamA, actorType: "USER", actorId: userId, action: "command.submit", severity: "CRITICAL", detail: { command: "rm -rf /srv/old" } },
    ] });
    expect((await getAuditStats(reader({ currentTeamId: teamB }))).highRiskByAction).toEqual({});
    expect((await getAuditStats(reader({}))).highRiskByAction).toEqual({ "command.submit": 1, "storage.file_delete": 1 });
  });
});
