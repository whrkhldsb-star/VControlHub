// @vitest-environment node
/**
 * The dashboard's grouped reads against a real, isolated PostgreSQL
 * (RUN_DATABASE_INTEGRATION_TESTS=1, loopback host, database name containing audit/test/_ci).
 */
import { randomUUID } from "node:crypto";
import { manualRunKey } from "@/lib/command/approval-identity";
import { beforeAll, describe, expect, it } from "vitest";

import { appTimeZoneDateKey } from "@/lib/datetime/time-zone";
import { prisma } from "@/lib/db";

import { dailyAuditActivity, hourlyServerUsage } from "../analytics-queries";
import { dashboardCommands, failedTaskSummary, openIncidentSummary } from "../attention-queries";
import { imageUploadTrend } from "@/lib/monitoring/dashboard";
import { downloadSummary } from "../download-summary";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

const RUN = process.env.RUN_DATABASE_INTEGRATION_TESTS === "1";
const HOUR = 3_600_000;

describe.skipIf(!RUN)("dashboard analytics, grouped in PostgreSQL", () => {
  const prefix = `dash-${randomUUID().slice(0, 8)}`;
  const team = `${prefix}-team`;
  const otherTeam = `${prefix}-other`;
  const owner = `${prefix}-viewer`;
  const session = { userId: owner, roles: [], currentTeamId: team };
  const server = (name: string) => `${prefix}-${name}`;
  // Fixed instants inside the last day, on the hour grid: 3 h ago and 2 h ago.
  const hourA = new Date(Math.floor(Date.now() / HOUR) * HOUR - 3 * HOUR);
  const hourB = new Date(hourA.getTime() + HOUR);
  const since = new Date(hourA.getTime() - HOUR);
  const at = (hour: Date, minutes: number) => new Date(hour.getTime() + minutes * 60_000);

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.createMany({ data: [team, otherTeam].map((id) => ({ id, name: id, slug: id })) });
    await prisma.user.create({ data: { id: owner, username: owner, passwordHash: "unused" } });
    await prisma.server.createMany({
      data: [
        { id: server("a"), teamId: team },
        { id: server("b"), teamId: team },
        { id: server("restricted"), teamId: team },
        { id: server("x"), teamId: otherTeam },
      ].map((row) => ({ name: row.id, host: "127.0.0.1", port: 1, username: "root", tags: [], ...row })),
    });
    const sample = (serverId: string, createdAt: Date, cpu: number | null, mem: number | null, disk: number | null, isOnline = true) =>
      ({ serverId, teamId: serverId === server("x") ? otherTeam : team, createdAt, cpuUsage: cpu, memUsage: mem, diskUsage: disk, isOnline, intervalSeconds: 300 });
    await prisma.metricSnapshot.createMany({
      data: [
        sample(server("a"), at(hourA, 5), 10, 20, 30),
        sample(server("a"), at(hourA, 35), 30, 40, 50),
        sample(server("b"), at(hourA, 59), 80, 90, 70),
        // Not measurements: an offline sample's zeros, a server with no metrics channel.
        sample(server("a"), at(hourA, 40), 0, 0, 0, false),
        sample(server("b"), at(hourA, 41), null, null, null),
        sample(server("b"), at(hourB, 0), 51, 49, 0.4),
        // Another customer's server, and a sample before the window.
        sample(server("x"), at(hourA, 10), 100, 100, 100),
        sample(server("a"), new Date(since.getTime() - 60_000), 99, 99, 99),
      ],
    });
  });

  it("counts all failures in the update window and returns the most recent in the caller's scope", async () => {
    const now = new Date();
    const dayAgo = new Date(now.getTime() - 24 * HOUR);
    const older = new Date(dayAgo.getTime() - 1);
    const job = { type: "test.failure", title: "batch", payload: {}, status: "FAILED" as const, teamId: team, createdBy: owner };
    await prisma.job.createMany({ data: [
      ...Array.from({ length: 52 }, () => ({ ...job, createdAt: dayAgo, updatedAt: dayAgo })),
      { ...job, title: "long-running job", createdAt: older, updatedAt: now },
      { ...job, createdAt: older, updatedAt: older },
      { ...job, createdBy: null, updatedAt: now },
      { ...job, teamId: otherTeam, updatedAt: now },
      { ...job, status: "COMPLETED", updatedAt: now },
    ] });
    expect(await failedTaskSummary(session, now)).toMatchObject({
      count: 53, latest: { title: "long-running job", source: "job", taskType: job.type, updatedAt: now },
    });
    expect((await failedTaskSummary({ ...session, roles: ["admin"] }, now)).count).toBe(54);
  });

  it("folds failed deployment commands only for deployment readers and keeps rollbacks visible", async () => {
    const now = new Date("2033-03-03T10:00:00Z");
    const command = { teamId: team, requesterId: owner, initiatedByType: "USER" as const, status: "FAILED" as const, title: prefix, command: "true" };
    const deploy = await prisma.commandRequest.create({ data: { ...command, origin: "DEPLOYMENT", updatedAt: now } });
    const template = await prisma.commandTemplate.create({ data: { name: prefix, command: "true", teamId: team } });
    const run = await prisma.deploymentRun.create({ data: {
      templateId: template.id, teamId: team, commandRequestId: deploy.id, createdBy: owner, variables: {}, renderedCommand: "true", serverIds: [],
    } });
    const both = { ...session, permissions: ["command:read" as const, "deploy:read" as const] };
    expect(await failedTaskSummary(both, now)).toMatchObject({ count: 1, latest: { id: run.id, source: "deployment" } });
    expect(await failedTaskSummary({ ...session, permissions: ["command:read"] }, now))
      .toMatchObject({ count: 1, latest: { id: deploy.id, source: "command" } });

    const later = new Date(+now + 1000);
    const rollback = await prisma.commandRequest.create({ data: { ...command, origin: "DEPLOYMENT_ROLLBACK", updatedAt: later } });
    const snapshot = await prisma.deploymentSnapshot.create({ data: {
      templateId: template.id, templateName: prefix, deployCommand: "true", variables: {}, serverIds: [],
    } });
    await prisma.deploymentRollbackRun.create({ data: {
      sourceRunId: run.id, snapshotId: snapshot.id, commandRequestId: rollback.id, rollbackCommand: "true", serverIds: [],
    } });
    expect(await failedTaskSummary(both, later)).toMatchObject({ count: 2, latest: { id: rollback.id, source: "command" } });
  });

  it("counts over 500 open incidents while excluding inaccessible servers, other customers and resolved rows", async () => {
    const rule = await prisma.alertRule.create({ data: { name: prefix, teamId: team, metric: "cpu_usage", operator: "gt", threshold: 90, serverIds: [], notifyChannels: [] } });
    const other = await prisma.alertRule.create({ data: { name: prefix, teamId: otherTeam, metric: "cpu_usage", operator: "gt", threshold: 90, serverIds: [], notifyChannels: [] } });
    await prisma.userServerAccess.create({ data: { userId: owner, serverId: server("b"), canRead: false } });
    const row = (n: number) => ({
      ruleId: rule.id, serverId: server("a"), serverName: "visible", metric: rule.metric, operator: rule.operator,
      threshold: 90, value: 99, title: `incident ${n}`, message: "high cpu", fingerprint: `${prefix}-${n}`, createdAt: hourA,
    });
    await prisma.alertIncident.createMany({ data: [
      ...Array.from({ length: 501 }, (_, n) => row(n)), { ...row(501), createdAt: hourB },
      { ...row(502), serverId: server("b") }, { ...row(503), ruleId: other.id },
      { ...row(504), status: "RESOLVED" },
    ] });
    expect(await openIncidentSummary(session)).toMatchObject({ count: 502, latest: { title: "incident 501", serverName: "visible" } });
  });

  it("returns empty incident and failed-task summaries for a teamless reader", async () => {
    const teamless = { ...session, currentTeamId: null };
    expect(await openIncidentSummary(teamless)).toEqual({ count: 0, latest: undefined });
    expect(await failedTaskSummary(teamless, new Date())).toEqual({ count: 0, latest: undefined, complete: true });
  });

  it("averages the measured samples of the given servers per UTC hour, oldest first", async () => {
    expect(await hourlyServerUsage(since, { ...session, roles: ["admin"] })).toEqual([
      { time: hourA.toISOString(), cpu: 40, memory: 50, disk: 50 },
      { time: hourB.toISOString(), cpu: 51, memory: 49, disk: 0 },
    ]);
  });

  it("projects only downloads on readable servers and paths into both the home totals and the daily chart", async () => {
    const account = { ...session, username: owner, mustChangePassword: false, permissions: ["storage:read" as const] };
    for (const name of ["a", "restricted", "x"]) {
      const drive = await prisma.storageNode.create({ data: {
        name, driver: "SFTP", basePath: "/data", serverId: server(name), teamId: name === "x" ? otherTeam : team,
      } });
      await prisma.userStorageAccess.create({ data: { userId: owner, storageNodeId: drive.id, pathPrefix: "shared", canRead: true } });
    }
    await prisma.userServerAccess.create({ data: { userId: owner, serverId: server("restricted"), canRead: false } });
    const task = { url: "https://example.test/file", targetPath: "/data/shared", status: "COMPLETED" as const, serverId: server("a"), teamId: team, createdAt: hourA };
    await prisma.downloadTask.createMany({ data: [
      task, { ...task, status: "PENDING", createdAt: new Date(0) },
      { ...task, status: "FAILED", targetPath: "/data/private" },
      { ...task, status: "RUNNING", serverId: server("restricted") },
      { ...task, status: "FAILED", serverId: server("x"), teamId: otherTeam },
    ] });
    expect((await downloadSummary(account)).totals).toEqual({ COMPLETED: 1, PENDING: 1 });
    expect(await downloadSummary(account, since)).toEqual({
      totals: { COMPLETED: 1 }, days: [{ date: appTimeZoneDateKey(hourA), completed: 1, failed: 0, pending: 0, running: 0 }],
    });

    // The attention summary applies the same server and path decisions to both title and count.
    const now = new Date("2034-04-05T12:00:00Z");
    const failed = { url: "https://example.test/signed?key=sample", teamId: team, createdBy: owner, serverId: server("a"), status: "FAILED" as const, updatedAt: now };
    const allowed = await prisma.downloadTask.create({ data: { ...failed, targetPath: "/data/shared" } });
    await prisma.downloadTask.create({ data: { ...failed, targetPath: "/data/private", updatedAt: new Date(+now + 1000) } });
    expect(await failedTaskSummary(session, new Date(+now + 1000))).toMatchObject({ count: 0 });
    expect(await failedTaskSummary({ ...session, permissions: ["storage:read"] }, new Date(+now + 1000)))
      .toMatchObject({ count: 1, latest: { id: allowed.id, title: allowed.id } });
  });

  it("keeps all outcomes at a download page boundary and checks grants on later pages", async () => {
    const id = randomUUID();
    const account = { ...session, currentTeamId: id, username: owner, mustChangePassword: false, permissions: ["storage:read" as const] };
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await prisma.server.create({ data: { id, name: id, teamId: id, host: "test.invalid", username: "fixture" } });
    await prisma.storageNode.create({ data: {
      serverId: id, teamId: id, name: id, driver: "SFTP", basePath: "/data",
      accessGrants: { create: { userId: owner, pathPrefix: "visible", canRead: true } },
    } });
    await prisma.$executeRaw`
      INSERT INTO download_tasks(id, url, "serverId", "teamId", "targetPath", "createdAt", "updatedAt")
      SELECT ${id} || i, 'https://test.invalid/a', ${id}, ${id}, '/data/hidden/' || i, ${hourA}, ${hourA}
      FROM generate_series(1, 3999) AS i`;
    const task = { teamId: id, serverId: id, url: "https://test.invalid/a", createdAt: hourA, targetPath: "/data/visible/a" };
    await prisma.downloadTask.createMany({ data: [
      { ...task, status: "RUNNING" }, { ...task, status: "COMPLETED" },
      { ...task, status: "COMPLETED" }, { ...task, status: "FAILED", targetPath: "/data/visible/b" },
      { ...task, status: "PENDING", targetPath: "/data/zzz" },
    ] });
    const totals = { RUNNING: 1, COMPLETED: 2, FAILED: 1 };
    expect((await downloadSummary(account)).totals).toEqual(totals);
    expect(await downloadSummary(account, since)).toEqual({
      totals, days: [{ date: appTimeZoneDateKey(hourA), completed: 2, running: 1, failed: 1, pending: 0 }],
    });
  });

  it("counts beyond the approval and target preview limits within the visible server scope", async () => {
    const initiator = prefix + "_manual%";
    await prisma.commandRequest.createMany({ data: Array.from({ length: 501 }, (_, i) => ({
      teamId: team, requesterId: owner, initiatedByType: "USER" as const, origin: "USER_UI" as const, title: "queued", command: "true", id: prefix + "-queue-" + i,
      idempotencyKey: i === 0 ? manualRunKey(initiator) : null,
    })) });
    const request = await prisma.commandRequest.findFirstOrThrow({ where: { teamId: team }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
    await prisma.commandTarget.createMany({ data: Array.from({ length: 53 }, (_, i) => ({ commandRequestId: request.id, serverId: server(i === 52 ? "x" : "a") })) });
    const result = await dashboardCommands({ ...session, permissions: ["server:read"] });
    expect(result.pendingApprovals).toBe(501);
    expect(result.requests).toHaveLength(5);
    expect(result.requests[0]).toMatchObject({ id: request.id, targetCount: 52 });
    const reviewer = await dashboardCommands({ ...session, userId: initiator, permissions: ["command:approve"] });
    expect(reviewer.review.count).toBe(500);
  });

  it("reads one customer's servers apart from another's, and nothing for no servers", async () => {
    expect(await hourlyServerUsage(since, { ...session, currentTeamId: otherTeam })).toEqual([{ time: hourA.toISOString(), cpu: 100, memory: 100, disk: 100 }]);
    expect(await hourlyServerUsage(since, { ...session, currentTeamId: null })).toEqual([]);
  });

  it("checks current grants and rejects samples transferred after access was established", async () => {
    const serverId = server("x");
    const viewer = { ...session, currentTeamId: otherTeam };
    expect(await hourlyServerUsage(since, viewer)).toHaveLength(1);
    await prisma.userServerAccess.create({ data: { serverId, userId: owner, canRead: false } });
    try {
      expect(await hourlyServerUsage(since, viewer)).toEqual([]);
      await prisma.$transaction([
        prisma.userServerAccess.deleteMany({ where: { serverId } }),
        prisma.server.update({ where: { id: serverId }, data: { teamId: team } }),
        prisma.metricSnapshot.updateMany({ where: { serverId }, data: { teamId: team } }),
      ]);
      expect(await hourlyServerUsage(since, viewer)).toEqual([]);
    } finally {
      await prisma.userServerAccess.deleteMany({ where: { serverId } });
      await prisma.server.update({ where: { id: serverId }, data: { teamId: otherTeam } });
      await prisma.metricSnapshot.updateMany({ where: { serverId }, data: { teamId: otherTeam } });
    }
  });

  it("includes every server when none are named (an administrator viewing all customers)", async () => {
    const all = await hourlyServerUsage(since, { ...session, roles: ["admin"], currentTeamId: null });
    // Other suites' rows may share the database: the hour of this suite's samples is at least there.
    const row = all.find((entry) => entry.time === hourB.toISOString());
    expect(row).toBeDefined();
    expect(all.map((entry) => entry.time)).toEqual([...all.map((entry) => entry.time)].sort());
  });

  it("excludes archived owners from the global metric average", async () => {
    await prisma.team.update({ where: { id: otherTeam }, data: { deletedAt: new Date() } });
    try {
      expect(await hourlyServerUsage(since, { ...session, currentTeamId: otherTeam })).toEqual([]);
      const all = await hourlyServerUsage(since, { ...session, roles: ["admin"], currentTeamId: null });
      expect(all.find(row => row.time === hourA.toISOString())?.cpu).toBe(40);
    } finally { await prisma.team.update({ where: { id: otherTeam }, data: { deletedAt: null } }); }
  });

  it("groups images at platform midnight within the owner, team and reporting window", async () => {
    const start = new Date("2026-08-01T15:00:00Z");
    const end = new Date("2026-08-01T17:00:00Z");
    const account = { ...session, username: owner, mustChangePassword: false };
    const image = (createdAt: Date, teamId = team) => ({
      filename: "item", storageKey: randomUUID(), sizeBytes: 512, mimeType: "image/png", userId: owner, createdAt, teamId,
    });
    await prisma.imageUpload.createMany({ data: [image(start), image(end), image(end), image(end, otherTeam), image(new Date(end.getTime() + 1))] });
    expect(await imageUploadTrend(account, start, false, end)).toEqual([
      { date: "2026-08-01", count: 1, size: 512 }, { date: "2026-08-02", count: 2, size: 1024 },
    ]);
    expect(await imageUploadTrend({ ...account, userId: "unrelated" }, start, false, end)).toEqual([]);
  });

  it("counts audit rows per application-time day and action, for one customer or all", async () => {
    const login = `${prefix}.login`;
    const logout = `${prefix}.logout`;
    // 15:00 and 17:00 UTC straddle midnight in Asia/Shanghai (the default application time zone).
    const evening = new Date("2026-08-01T15:00:00.000Z");
    const afterMidnight = new Date("2026-08-01T17:00:00.000Z");
    const row = (action: string, createdAt: Date, teamId: string | null) => ({ actorType: "SYSTEM" as const, action, createdAt, teamId, detail: {} });
    await prisma.auditLog.createMany({
      data: [
        row(login, evening, team),
        row(login, evening, team),
        row(logout, evening, team),
        row(login, afterMidnight, team),
        row(login, afterMidnight, otherTeam),
        row(login, afterMidnight, null),
        // Before the window.
        row(login, new Date("2026-07-01T00:00:00.000Z"), team),
      ],
    });
    const windowStart = new Date("2026-07-20T00:00:00.000Z");
    const now = new Date("2026-08-02T03:00:00.000Z");
    const mine = (days: Awaited<ReturnType<typeof dailyAuditActivity>>) =>
      days.map((day) => ({ date: day.date, actions: Object.fromEntries(Object.entries(day.actions).filter(([action]) => action.startsWith(prefix))) }))
        .filter((day) => Object.keys(day.actions).length > 0);

    const admin = { userId: `${prefix}-admin`, roles: ["admin" as const], permissions: [] };
    const scoped = await dailyAuditActivity(windowStart, { ...admin, currentTeamId: team }, now);
    expect(scoped).toEqual([
      { date: appTimeZoneDateKey(evening), total: 3, actions: { [login]: 2, [logout]: 1 } },
      { date: appTimeZoneDateKey(afterMidnight), total: 1, actions: { [login]: 1 } },
    ]);
    expect(appTimeZoneDateKey(evening)).not.toBe(appTimeZoneDateKey(afterMidnight));

    expect(mine(await dailyAuditActivity(windowStart, { ...admin, currentTeamId: null }, now))).toEqual([
      { date: appTimeZoneDateKey(evening), actions: { [login]: 2, [logout]: 1 } },
      { date: appTimeZoneDateKey(afterMidnight), actions: { [login]: 3 } },
    ]);
  });
});
