// @vitest-environment node
import { beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { NotFoundError } from "@/lib/errors";
import type { TeamSession } from "@/lib/auth/team-scope";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { getServerDiagnosis } from "../diagnosis";
import { getServerActivity } from "../activity";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("server activity visibility", () => {
  const teamId = "activity-owner";
  const other = "activity-previous";
  const serverId = "activity-web";
  const viewer: TeamSession = { userId: "reader", currentTeamId: teamId, roles: ["viewer"], permissions: ["server:read"] };
  const operator: TeamSession = { ...viewer, permissions: ["server:read", "command:read", "notification:manage"] };
  const when = (minute: number) => new Date(Date.UTC(2026, 9, 1, 0, minute));

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.createMany({ data: [teamId, other].map(id => ({ id, slug: id, name: id })) });
    await prisma.user.createMany({ data: ["reader", "author", "denied"].map(id => ({ id, username: id, passwordHash: "unused" })) });
    await prisma.server.create({ data: { id: serverId, teamId, name: "web", host: "example.invalid", username: "fixture" } });
    await prisma.userServerAccess.create({ data: { serverId, userId: "denied", canRead: false } });
    for (const [id, owner] of [["command", teamId], ["old-command", other]] as const) {
      await prisma.commandRequest.create({ data: {
        id, teamId: owner, requesterId: "author", title: "sensitive first line", command: "sensitive first line\nexit 0",
        status: "COMPLETED", initiatedByType: "USER", origin: "USER_UI", createdAt: when(3),
        targets: { create: { serverId, status: "COMPLETED", stdout: "secret output" } },
      } });
    }
    for (const [id, owner, minute] of [["platform", null, 4], ["current", teamId, 2], ["old", other, 6]] as const) {
      const rule = await prisma.alertRule.create({ data: {
        teamId: owner, name: id, metric: "cpu_usage", operator: "gt", threshold: 80, onCallUserIds: ["reader"],
      } });
      await prisma.alertIncident.create({ data: {
        id, ruleId: rule.id, serverId, serverName: "web", fingerprint: id, metric: "cpu_usage", operator: "gt",
        threshold: 80, value: 88, title: "CPU", message: "message", createdAt: when(minute), lastNotifyError: "delivery secret",
      } });
    }
    await prisma.vpsBackupRecord.create({ data: {
      id: "backup", serverId, backupType: "nginx-config", status: "FAILED", createdAt: when(1), localPath: "archive secret",
    } });
  });

  it("compares adjacent windows, excludes offline placeholders and gates each diagnosis source", async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ["Date"] }).setSystemTime(when(35));
    onTestFinished(() => { vi.useRealTimers(); });
    const minute = 60_000;
    const at = (minutes: number) => new Date(Date.now() - minutes * minute);
    await prisma.metricSnapshot.createMany({ data: [
      { cpuUsage: 30, createdAt: at(65), isOnline: true },
      { cpuUsage: 0, createdAt: at(20), isOnline: false },
      { cpuUsage: 90, createdAt: at(15), isOnline: true, processCount: 120 },
    ].map(row => ({ ...row, serverId, teamId, intervalSeconds: 300 })) });
    await prisma.quickService.create({ data: {
      instanceKey: serverId, serverId, name: "worker", slug: "worker", status: "running", image: "worker:v1", port: 8081,
      envJson: "service secret",
    } });
    await prisma.executionLog.create({ data: { serverId, commandRequestId: "command", summary: "log secret", createdAt: when(4) } });
    const limited = await getServerDiagnosis(viewer, serverId, 1);
    expect(limited).toMatchObject({
      previous: { cpuAverage: 30 }, current: { samples: 2, offline: 1, cpuAverage: 90 },
      cpuPeakSample: { cpuUsage: 90, processCount: 120 },
    });
    for (const field of ["deployments", "incidents", "executions", "containers"]) expect(limited).not.toHaveProperty(field);
    const result = await getServerDiagnosis(operator, serverId, 1);
    expect(result.executions?.map(row => row.id)).toEqual(["command"]);
    expect(result.executions?.[0]).toMatchObject({ logCount: 1, lastLogAt: when(4).toISOString() });
    expect(result).not.toHaveProperty("containers");
    const docker = await getServerDiagnosis({ ...viewer, permissions: ["server:read", "docker:manage"] }, serverId);
    expect(docker.containers).toEqual([{ slug: "worker", status: "running", recordedAt: expect.any(String) }]);
    expect(result.incidents?.map(row => row.id)).toEqual(["platform", "current"]);
    expect(JSON.stringify(result)).not.toMatch(/sensitive|secret/);
    await expect(getServerDiagnosis({ ...operator, userId: "denied" }, serverId)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("merges only the current owner's activity, hiding command-derived titles, output and delivery data", async () => {
    const events = await getServerActivity(operator, serverId, true);
    expect(events.map(event => event.id)).toEqual(["platform", "command", "current", "backup"]);
    expect(events[1]).toMatchObject({ kind: "command", title: null, at: when(3).toISOString() });
    expect(JSON.stringify(events)).not.toMatch(/secret|sensitive/);
    const admin = await getServerActivity({ currentTeamId: null, roles: ["admin"], userId: "admin" }, serverId, true);
    expect(admin.map(event => event.id)).toEqual(events.map(event => event.id));
    expect(admin[1]).toMatchObject({ title: "sensitive first line" });
  });

  it("keeps on-call and token access distinct and enforces the host grant", async () => {
    expect((await getServerActivity(viewer, serverId, true)).map(event => event.id)).toEqual(["current", "backup"]);
    expect((await getServerActivity(viewer, serverId, false)).map(event => event.id)).toEqual(["backup"]);
    await expect(getServerActivity({ ...operator, userId: "denied" }, serverId, true)).rejects.toBeInstanceOf(NotFoundError);
    await expect(getServerActivity({ ...operator, currentTeamId: other }, serverId, true)).rejects.toBeInstanceOf(NotFoundError);
  });
});
