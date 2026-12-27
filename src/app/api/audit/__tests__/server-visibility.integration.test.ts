// @vitest-environment node
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { hashApiToken } from "@/lib/auth/api-token-verification";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { getAuditStats, listAuditLogs, listRecentAuditLogs, prepareAuditExport } from "@/lib/audit/service";
import { GET as list } from "../route";
import { GET as download } from "../export/route";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("server access in PostgreSQL audit queries", () => {
  const teamId = randomUUID();
  const userId = randomUUID();
  const visible = randomUUID();
  const denied = randomUUID();
  const token = randomUUID();
  const id = () => randomUUID();
  const [allowedCommand, deniedCommand, allowedSync, deniedSync, allowedTask, deniedTask] = [id(), id(), id(), id(), id(), id()];
  const [allowedDownload, deniedDownload, unrelatedDownload] = [id(), id(), id()];
  const source = "https://files.example.test:8080";
  const signed = "HTTPS://private-user:secret-password@files.example.test:8080/it's-private?signature=secret-signature";
  const magnet = "magnet:?xt=urn:btih:secret-hash&tr=https%3A%2F%2Fprivate-tracker";
  const session: SessionPayload = {
    currentTeamId: teamId, userId, username: userId, roles: [], mustChangePassword: false,
    permissions: ["audit:read", "server:read"],
  };
  const sampleAt = new Date().toISOString();
  const trigger = (serverId: string) => ({
    playbookId: id(), playbookName: "disk-full", runId: id(), metric: "disk", operator: "gt", threshold: 90,
    readings: [{ serverId, value: 97, sampleAt }],
  });
  // Each detail has the shape its writer gives it; `reaches` names the servers behind it.
  const events: Array<{ action: string; detail: object; reaches: "nothing" | "visible" | "denied" | "removed"; actorType?: "SYSTEM" }> = [
    { action: "ticket.create", detail: { ticketId: id(), title: "Need a read-only account" }, reaches: "nothing" },
    { action: "auth.login_password_ok", detail: { username: userId, ip: "203.0.113.7" }, reaches: "nothing" },
    // A durable job's id under another action is no sync job, even when the ids are equal.
    { action: "backup.retry", detail: { backupId: id(), jobId: deniedSync, deduped: false }, reaches: "nothing" },
    { action: "download.create", detail: { serverId: visible, taskId: allowedDownload, url: signed }, reaches: "visible" },
    { action: "download.cancel", detail: { taskId: allowedDownload, url: magnet }, reaches: "visible" },
    { action: "download.cancel", detail: { taskId: deniedDownload, url: signed }, reaches: "denied" },
    { action: "download.cancel", detail: { taskId: unrelatedDownload, url: signed }, reaches: "denied" },
    { action: "download.purge", detail: { taskId: id(), url: signed }, reaches: "denied" },
    { action: "download.dispatch_failed", detail: { succeededTaskIds: [allowedDownload], errorMessage: "Transfer failed " + signed }, reaches: "visible" },
    { action: "server.create", detail: { serverId: visible, name: "billing_50%", host: "93.184.216.51" }, reaches: "visible" },
    { action: "server.create", detail: { serverId: denied, name: "archive", host: "10.205.5.52" }, reaches: "denied" },
    { action: "server.delete", detail: { serverId: id(), name: "retired" }, reaches: "removed" },
    { action: "deployment.create", detail: { deploymentId: id(), templateId: id(), serverIds: [visible, denied], reason: null }, reaches: "denied" },
    { action: "sync_job.create", detail: { jobId: deniedSync, syncType: "MIRROR", sourceServerId: visible, targetServerId: denied }, reaches: "denied" },
    { action: "command.submit", detail: { commandRequestId: allowedCommand, title: "rotate logs", status: "PENDING_APPROVAL", targetCount: 1, requiresApproval: true, submissionMode: "user" }, reaches: "visible" },
    { action: "command.submit", detail: { commandRequestId: deniedCommand, title: "restart archive", status: "PENDING_APPROVAL", targetCount: 2, requiresApproval: true, submissionMode: "user" }, reaches: "denied" },
    { action: "command.approve", detail: { commandRequestId: deniedCommand, comment: null }, reaches: "denied" },
    { action: "command.execute.completed", actorType: "SYSTEM", detail: { commandRequestId: allowedCommand, title: "rotate logs", status: "COMPLETED", completedCount: 1, totalCount: 1, skippedCount: 0, summary: "All 1 succeeded", requesterId: userId }, reaches: "visible" },
    { action: "command.execute.failed", actorType: "SYSTEM", detail: { commandRequestId: deniedCommand, title: "restart archive", status: "FAILED", completedCount: 1, totalCount: 2, skippedCount: 0, summary: "1 of 2 succeeded", requesterId: userId }, reaches: "denied" },
    { action: "sync_job.run", detail: { jobId: allowedSync, runId: id(), syncType: "MIRROR", status: "SUCCESS", lastSyncResult: "ok", ok: true }, reaches: "visible" },
    { action: "sync_job.run", detail: { jobId: deniedSync, runId: id(), syncType: "MIRROR", status: "FAILED", lastSyncResult: "10.205.5.52 refused", ok: false }, reaches: "denied" },
    { action: "scheduled_task.create", detail: { taskId: allowedTask, name: "nightly logs", cronExpression: "0 3 * * *", serverCount: 1, status: "ACTIVE" }, reaches: "visible" },
    { action: "scheduled_task.update", detail: { taskId: deniedTask, name: "archive 10.205.5.52 cleanup", cronExpression: "0 4 * * *", serverCount: 1, status: "ACTIVE" }, reaches: "denied" },
    { action: "playbook.trigger.metric", actorType: "SYSTEM", detail: trigger(visible), reaches: "visible" },
    { action: "playbook.trigger.metric", actorType: "SYSTEM", detail: trigger(denied), reaches: "denied" },
  ];
  const count = (...reaches: Array<(typeof events)[number]["reaches"]>) => events.filter((event) => reaches.includes(event.reaches)).length;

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
    await prisma.server.createMany({ data: [visible, denied].map(serverId => ({
      id: serverId, teamId, name: serverId, host: serverId + ".invalid", username: "root", tags: [],
    })) });
    await prisma.userServerAccess.create({ data: { serverId: denied, userId } });
    await prisma.downloadTask.createMany({ data: [
      { id: allowedDownload, serverId: visible, teamId, url: magnet, targetPath: "/" },
      { id: deniedDownload, serverId: denied, teamId, url: signed, targetPath: "/" },
      { id: unrelatedDownload, serverId: visible, teamId: null, url: signed, targetPath: "/" },
    ] });
    for (const [commandId, serverIds] of [[allowedCommand, [visible]], [deniedCommand, [visible, denied]]] as const) {
      await prisma.commandRequest.create({ data: {
        id: commandId, teamId, title: commandId, command: "uptime", initiatedByType: "USER", origin: "USER_UI", requesterId: userId,
        targets: { create: serverIds.map(serverId => ({ serverId })) },
      } });
    }
    await prisma.syncJob.createMany({ data: ([[allowedSync, visible], [deniedSync, denied]] as const).map(([jobId, target]) => ({
      id: jobId, teamId, name: jobId, sourceServerId: visible, sourcePath: "/data", targetServerId: target, targetPath: "/backup",
    })) });
    await prisma.scheduledTask.createMany({ data: ([[allowedTask, visible], [deniedTask, denied]] as const).map(([taskId, serverId]) => ({
      id: taskId, teamId, name: taskId, cronExpression: "0 3 * * *", command: "uptime", serverIds: [serverId],
    })) });
    await prisma.auditLog.createMany({ data: events.map(({ action, detail, actorType }) => ({
      action, detail, teamId, actorType: actorType ?? "USER", actorId: actorType ? null : userId,
    })) });
  });

  it("[D2] hides events whose command, sync job, scheduled task or metric reading reaches a denied server", async () => {
    const shown = count("nothing", "visible", "removed");
    expect(await listAuditLogs({ session, pageSize: 1 })).toMatchObject({ total: shown, totalPages: shown });
    for (const action of ["command.submit", "command.approve", "command.execute", "sync_job.run", "scheduled_task.update", "playbook.trigger.metric"]) {
      const logs = (await listAuditLogs({ session, action })).logs;
      expect(logs.map(log => log.detail), action).toEqual(events.filter(event => event.reaches !== "denied"
        && (event.action === action || event.action.startsWith(action + "."))).map(event => event.detail));
    }
    const recent = await listRecentAuditLogs(session, 50);
    expect(recent).toHaveLength(shown);
    expect(await getAuditStats(session)).toMatchObject({
      total: shown, recentCount: shown, bySeverity: { INFO: shown },
      byAction: { "command.submit": 1, "sync_job.run": 1, "scheduled_task.create": 1, "playbook.trigger.metric": 1, "server.delete": 1 },
      // A command counts as high-risk by its own risk (its submission's severity), not for having run.
      highRiskByAction: { "server.delete": 1 },
    });
  });

  it("scopes before pagination, actor and literal searches, statistics and export", async () => {
    for (const search of ["archive", "10.205.5.52", denied]) {
      expect(await listAuditLogs({ session, search })).toMatchObject({ logs: [], total: 0 });
      expect((await prepareAuditExport({ session, search })).count).toBe(0);
    }
    expect((await listAuditLogs({ session, actorId: userId, search: "BILLING_50%" })).total).toBe(1);
    // A deleted server leaves its history, including who deleted it, to the customer's auditors.
    expect((await listAuditLogs({ session, action: "server.delete" })).total).toBe(1);
    const result = await prepareAuditExport({ session });
    const rows = [];
    for await (const batch of result.batches) rows.push(...batch);
    expect(result.count).toBe(count("nothing", "visible", "removed"));
    expect(rows).toHaveLength(result.count);
    const exported = JSON.stringify(rows);
    // The backup retry still carries its durable job id, which the fixture made equal to the denied sync job's.
    for (const secret of [denied, deniedCommand, deniedTask, "10.205.5.52", "archive"]) expect(exported).not.toContain(secret);
  });

  it("keeps permitted server events in Bearer reads and CSV exports while hiding denied servers", async () => {
    const headers = { authorization: `Bearer ${token}` };
    const response = await list(new Request("http://local/api/audit?action=server.create", { headers }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ total: 1, logs: [{ detail: { serverId: visible } }] });
    const csv = await download(new Request("http://local/api/audit/export?action=command.execute", { headers }));
    expect(csv.status).toBe(200);
    const data = await csv.text();
    expect(data).toContain(allowedCommand);
    expect(data).not.toContain(deniedCommand);
  });

  it("keeps download credentials out of historical reads, searches, counts and both export formats", async () => {
    const admin = { ...session, roles: ["admin" as const], permissions: undefined };
    for (const reader of [session, admin]) {
      const matches = async (search: string) => {
        const rows = await listAuditLogs({ session: reader, search });
        expect((await prepareAuditExport({ session: reader, search })).count).toBe(rows.total);
        return rows.logs;
      };
      for (const term of ["private-user", "secret-password", "secret-signature", "it's-private", "secret-hash", "private-tracker"]) {
        expect(await matches(term)).toEqual([]);
      }
      expect(await matches("Transfer failed")).toMatchObject([{ detail: { errorMessage: "Transfer failed [URL]" } }]);
      expect(await matches("magnet:")).toMatchObject([{ detail: { url: "magnet:" } }]);
      const byOrigin = await matches(source);
      expect(byOrigin).toHaveLength(reader === session ? 1 : 4);
      expect(byOrigin.every(row => row.detail.url === source)).toBe(true);
    }
    const headers = { authorization: `Bearer ${token}` };
    const response = await list(new Request("http://local/api/audit?action=download.cancel", { headers }));
    expect(await response.json()).toMatchObject({ total: 1, logs: [{ detail: { taskId: allowedDownload, url: "magnet:" } }] });
    for (const format of ["csv", "json"]) {
      const exported = await download(new Request("http://local/api/audit/export?search=download.&format=" + format, { headers }));
      expect(exported.status).toBe(200);
      const text = await exported.text();
      expect(text).toContain(source);
      expect(text).toContain("Transfer failed [URL]");
      expect(text).not.toMatch(/private|secret|download\.purge/);
      expect(text).not.toContain(deniedDownload);
    }
    const original = await prisma.auditLog.findFirstOrThrow({ where: { action: "download.create", teamId } });
    expect(original.detail).toMatchObject({ url: signed });
  });

  it("checks the template and the live grant and keeps administrator access separate", async () => {
    expect((await getAuditStats({ ...session, roles: ["admin"] })).total).toBe(events.length);
    expect((await getAuditStats({ ...session, permissions: ["audit:read"] })).total).toBe(count("nothing"));
    expect((await getAuditStats(session)).total).toBe(count("nothing", "visible", "removed"));
    const snapshot = await prepareAuditExport({ session });
    await prisma.userServerAccess.create({ data: { userId, serverId: visible } });
    try {
      expect((await getAuditStats(session)).total).toBe(count("nothing", "removed"));
      const rows = [];
      for await (const batch of snapshot.batches) rows.push(...batch);
      expect(rows).toHaveLength(count("nothing", "removed"));
    } finally {
      await prisma.userServerAccess.delete({ where: { userId_serverId: { userId, serverId: visible } } });
    }
  });
});
