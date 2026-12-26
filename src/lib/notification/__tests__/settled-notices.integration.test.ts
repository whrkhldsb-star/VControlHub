// @vitest-environment node
import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acknowledgeAlertIncident, resolveAlertIncidentManually } from "@/lib/alert/incidents";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { getVisibleNotificationForPush } from "../inbox";
import { createNotification, getUnreadCount, notifyCommandResult, type NotificationType } from "../service";
import { settleAllNotices, settleNotices } from "../settled";

const pushed = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notification/publisher", () => ({ pushUnreadCount: pushed, pushNotification: vi.fn() }));

/**
 * The owner of a small installation had four hundred unread notices: every command that had succeeded, every alert that
 * was over, and every alert of the last month that nobody had to look at any more. The count said nothing.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("what the unread count counts (PostgreSQL)", () => {
  const id = `settled-${randomUUID()}`;
  const colleague = `${id}-b`;
  const session = { userId: id, username: id, displayName: id, roles: ["admin" as const], currentTeamId: id };
  const notice = (type: NotificationType, actionUrl?: string, userId = id) => createNotification({ userId, type, title: type, message: type, teamId: id, actionUrl });
  const incident = (name: string, status: "OPEN" | "ACKNOWLEDGED" | "RESOLVED" = "OPEN") => prisma.alertIncident.create({ data: {
    id: `${id}-${name}`, fingerprint: `${id}-${name}`, ruleId: id, serverName: "web-1", metric: "cpu_usage", status, operator: "gte", threshold: 90, value: 95, title: "CPU", message: "CPU",
  } });
  const request = (name: string, status: "PENDING_APPROVAL" | "RUNNING" | "COMPLETED") => prisma.commandRequest.create({ data: {
    id: `${id}-${name}`, title: name, command: "uptime", requesterId: id, teamId: id, initiatedByType: "USER", origin: "USER_UI", status,
  } });
  const alert = (name: string, userId = id) => notice("server_alert", `/alert-rules?incident=${id}-${name}`, userId);
  const unread = async (userId = id) => (await prisma.notification.findMany({ where: { userId, isRead: false }, orderBy: { createdAt: "asc" } })).map((row) => `${row.type} ${row.actionUrl?.split(`${id}-`)[1] ?? ""}`.trim());

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id, name: id, slug: id } });
    const admin = await prisma.role.upsert({ where: { key: "admin" }, create: { key: "admin", name: "admin" }, update: {} });
    for (const userId of [id, colleague]) await prisma.user.create({ data: { id: userId, username: userId, passwordHash: "fixture", status: "ACTIVE", mustChangePassword: false, roles: { create: { roleId: admin.id } } } });
    await prisma.alertRule.create({ data: { id, name: id, metric: "cpu_usage", operator: "gte", threshold: 90, teamId: id } });
  });
  beforeEach(async () => {
    await prisma.notification.deleteMany({ where: { userId: { in: [id, colleague] } } });
    await prisma.alertIncident.deleteMany({ where: { ruleId: id } });
    await prisma.commandRequest.deleteMany({ where: { requesterId: id } });
    pushed.mockClear();
  });

  it("is not raised by good news, which an open page is told as read; a failure raises it", async () => {
    await request("done", "COMPLETED");
    const good = await notifyCommandResult(id, "", "completed", id, `${id}-done`);
    await notice("alert_resolved", `/alert-rules?incident=${id}-gone`);
    expect(await getUnreadCount(session)).toBe(0);
    expect(await getVisibleNotificationForPush(id, good.id)).toMatchObject({ isRead: true });
    await notifyCommandResult(id, "", "failed", id, `${id}-done`);
    expect(await unread()).toEqual(["command_failed done"]);
  });

  it("drops an alert for everybody once a person takes it over or closes it, and no other alert", async () => {
    for (const name of ["taken", "closed", "open"]) {
      await incident(name);
      await alert(name);
      await alert(name, colleague);
    }
    await acknowledgeAlertIncident({ incidentId: `${id}-taken`, userId: id, session });
    await resolveAlertIncidentManually({ incidentId: `${id}-closed`, userId: id, session });
    for (const userId of [id, colleague]) expect(await unread(userId)).toEqual(["server_alert open"]);
    expect(new Set(pushed.mock.calls.map(([userId]) => userId))).toEqual(new Set([id, colleague]));
  });

  it("keeps one notice of an alert that is still open, the newest: an escalation says what the ones before it said", async () => {
    await incident("loud");
    await alert("loud");
    await alert("loud", colleague);
    const escalation = await alert("loud");
    await settleNotices({ incidentId: `${id}-loud` });
    expect((await prisma.notification.findMany({ where: { userId: id, isRead: false } })).map((row) => row.id)).toEqual([escalation.id]);
    expect(await unread(colleague)).toEqual(["server_alert loud"]);
  });

  it("keeps the first notice in inbox order when two escalations have the same millisecond", async () => {
    await incident("same-time");
    const createdAt = new Date("2026-12-20T00:00:00Z");
    await prisma.notification.createMany({ data: ["a", "b"].map(suffix => ({
      id: id + suffix, userId: id, teamId: id, createdAt, type: "server_alert",
      title: "CPU", message: "CPU", actionUrl: `/alert-rules?incident=${id}-same-time`,
    })) });
    await settleNotices({ incidentId: `${id}-same-time` });
    expect(await prisma.notification.findMany({ where: { userId: id, isRead: false }, select: { id: true } }))
      .toEqual([{ id: id + "b" }]);
    expect(await settleAllNotices()).toBe(0);
  });

  it("drops what waited for a decision, and an approval once its command has ended", async () => {
    await request("run", "PENDING_APPROVAL");
    await request("other", "PENDING_APPROVAL");
    const link = (name: string) => `/requests?requestId=${id}-${name}`;
    for (const name of ["run", "other"]) await notice("command_pending", link(name), colleague);
    // One that names no request is about none we could ask for: it stays until it is read.
    const general = await notice("command_pending", "/requests", colleague);
    await settleAllNotices();
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: general.id } })).isRead).toBe(false);
    // Or for a month: such rows are from before notices named their request, and nobody waits for them any more.
    await prisma.notification.update({ where: { id: general.id }, data: { createdAt: new Date(Date.now() - 31 * 86_400_000) } });
    await settleAllNotices();
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: general.id } })).isRead).toBe(true);
    await prisma.notification.delete({ where: { id: general.id } });

    await prisma.commandRequest.update({ where: { id: `${id}-run` }, data: { status: "RUNNING" } });
    await notifyCommandResult(id, "", "approved", id, `${id}-run`);
    expect(await unread(colleague)).toEqual(["command_pending other"]);
    expect(await unread()).toEqual(["command_approved run"]);

    await prisma.commandRequest.update({ where: { id: `${id}-run` }, data: { status: "COMPLETED" } });
    await notifyCommandResult(id, "", "completed", id, `${id}-run`);
    expect(await unread()).toEqual([]);
  });

  it("is swept of what earlier releases left: good news stored unread, closed alerts, a rule that is gone, ended requests", async () => {
    await incident("open");
    await incident("over", "RESOLVED");
    await request("ended", "COMPLETED");
    const rows: Array<[NotificationType, string | null]> = [
      ["command_completed", "/requests?requestId=x"], ["alert_resolved", `/alert-rules?incident=${id}-over`], ["server_alert", `/alert-rules?incident=${id}-over`],
      ["server_alert", `/alert-rules?incident=${id}-deleted`], ["command_approved", `/requests?requestId=${id}-ended`],
      ["server_alert", `/alert-rules?incident=${id}-open`], ["server_alert", "/alert-rules"], ["command_failed", `/requests?requestId=${id}-ended`], ["system", null],
    ];
    for (const [type, actionUrl] of rows) await prisma.notification.create({ data: { userId: id, teamId: id, type, title: type, message: type, actionUrl, isRead: false } });

    await settleAllNotices();

    // What is still open, a test message of a rule, a failure and a word from the platform stay.
    expect((await unread()).toSorted()).toEqual(["command_failed ended", "server_alert", "server_alert open", "system"]);
    expect(pushed).toHaveBeenCalledWith(id);
    pushed.mockClear();
    await settleAllNotices();
    expect(pushed).not.toHaveBeenCalledWith(id);
  });
});
