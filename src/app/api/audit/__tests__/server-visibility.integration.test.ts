// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { hashApiToken } from "@/lib/auth/api-token-verification";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { getAuditStats, listAuditLogs, prepareAuditExport } from "@/lib/audit/service";
import { GET as list } from "../route";
import { GET as download } from "../export/route";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("server access in PostgreSQL audit queries", () => {
  const teamId = randomUUID();
  const userId = randomUUID();
  const visible = randomUUID();
  const denied = randomUUID();
  const token = randomUUID();
  const session: SessionPayload = {
    currentTeamId: teamId, userId, username: userId, roles: [], mustChangePassword: false,
    permissions: ["audit:read", "server:read"],
  };

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id: teamId, name: teamId, slug: teamId } });
    await prisma.user.create({ data: { id: userId, username: userId, passwordHash: "invalid", mustChangePassword: false } });
    await prisma.identityTemplate.create({ data: { id: teamId, name: teamId, permissions: ["audit:read", "server:read"] } });
    await prisma.teamMember.create({ data: { teamId, userId, identityTemplateId: teamId } });
    await prisma.apiToken.create({ data: {
      name: userId, createdBy: userId, teamId, scopes: ["read"],
      tokenHash: hashApiToken(token), tokenPrefix: token.slice(0, 4), tokenSuffix: token.slice(-4),
    } });
    await prisma.server.createMany({ data: [visible, denied].map(id => ({
      id, teamId, name: id, host: id + ".invalid", username: "root", tags: [],
    })) });
    await prisma.userServerAccess.create({ data: { serverId: denied, userId } });
    await prisma.auditLog.createMany({ data: [
      { action: "ticket.create", detail: { serverId: null } },
      { action: "server.create", detail: { serverId: visible, name: "billing_50%" } },
      { action: "server.create", detail: { serverId: denied, host: "10.205.5.52", name: "archive" } },
      { action: "server.delete", detail: { serverId: "removed" } },
      { action: "deployment.create", detail: { serverIds: [visible, denied] } },
      { action: "sync_job.create", detail: { sourceServerId: visible, targetServerId: denied } },
      { action: "command.execute.completed", detail: { serverIds: [visible] } },
      { action: "auth.login_password_ok", detail: {} },
    ].map(row => ({ ...row, teamId, actorType: "USER" as const, actorId: userId })) });
  });

  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { teamId } });
    await prisma.server.deleteMany({ where: { teamId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.identityTemplate.deleteMany({ where: { id: teamId } });
    await prisma.team.deleteMany({ where: { id: teamId } });
    await prisma.$disconnect();
  });

  it("scopes before pagination, actor and literal searches, statistics and export", async () => {
    expect(await listAuditLogs({ session, pageSize: 1 })).toMatchObject({ total: 5, totalPages: 5 });
    for (const search of ["archive", "10.205.5.52", denied]) {
      expect(await listAuditLogs({ session, search })).toMatchObject({ logs: [], total: 0 });
      expect((await prepareAuditExport({ session, search })).count).toBe(0);
    }
    expect((await listAuditLogs({ session, actorId: userId, search: "BILLING_50%" })).total).toBe(1);
    expect((await listAuditLogs({ session, action: "command.execute" })).total).toBe(1);
    // A deleted server leaves its history, including who deleted it, to the customer's auditors.
    expect((await listAuditLogs({ session, action: "server.delete" })).total).toBe(1);
    expect(await getAuditStats(session)).toMatchObject({
      total: 5, recentCount: 5, bySeverity: { INFO: 5 }, byAction: { "server.create": 1, "server.delete": 1 },
      highRiskByAction: { "command.execute": 1 },
    });
    const result = await prepareAuditExport({ session });
    const rows = [];
    for await (const batch of result.batches) rows.push(...batch);
    expect(result.count).toBe(5);
    expect(rows).toHaveLength(5);
    expect(JSON.stringify(rows)).not.toContain(denied);
  });

  it("keeps permitted server events in Bearer reads and CSV exports while hiding denied servers", async () => {
    const headers = { authorization: `Bearer ${token}` };
    const response = await list(new Request("http://local/api/audit?action=server.create", { headers }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ total: 1, logs: [{ detail: { serverId: visible } }] });
    const csv = await download(new Request("http://local/api/audit/export?action=server.create", { headers }));
    expect(csv.status).toBe(200);
    const data = await csv.text();
    expect(data).toContain(visible);
    expect(data).not.toContain(denied);
    expect(data).not.toContain("10.205.5.52");
  });

  it("checks the template and the live grant and keeps administrator access separate", async () => {
    expect((await getAuditStats({ ...session, roles: ["admin"] })).total).toBe(8);
    expect((await getAuditStats({ ...session, permissions: ["audit:read"] })).total).toBe(2);
    expect((await getAuditStats(session)).total).toBe(5);
    const snapshot = await prepareAuditExport({ session });
    await prisma.userServerAccess.create({ data: { userId, serverId: visible } });
    try {
      expect((await getAuditStats(session)).total).toBe(3);
      const rows = [];
      for await (const batch of snapshot.batches) rows.push(...batch);
      expect(rows).toHaveLength(3);
    } finally {
      await prisma.userServerAccess.delete({ where: { userId_serverId: { userId, serverId: visible } } });
    }
  });
});
