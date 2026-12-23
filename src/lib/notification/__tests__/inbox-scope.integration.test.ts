// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { createNotification, deleteNotification, getUnreadCount, listUserNotifications, markAllAsRead, markAsRead, readUnreadCount } from "../service";

import { readInboxPage } from "../inbox-actions";
import { getVisibleNotificationForPush } from "../inbox";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

vi.mock("@/lib/notification/publisher", () => ({ pushUnreadCount: vi.fn(), pushNotification: vi.fn() }));

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("transferred recipient inbox (PostgreSQL)", () => {
	const userId = `inbox-${randomUUID()}`;
	const teamA = `${userId}-a`;
	const teamB = `${userId}-b`;
	const session = { userId, currentTeamId: teamB, roles: [] };

	beforeAll(async () => {
		assertDisposableTestDatabase();
		await prisma.$transaction(async tx => {
			await tx.team.createMany({ data: [teamA, teamB].map(id => ({ id, name: id, slug: id })) });
			await tx.identityTemplate.create({ data: { id: userId, name: userId, permissions: [] } });
			await tx.user.create({ data: { id: userId, username: userId, passwordHash: "test", status: "ACTIVE", mustChangePassword: false } });
			await tx.teamMember.create({ data: { userId, teamId: teamA, identityTemplateId: userId } });
			await tx.notification.createMany({ data: [
				{ teamId: teamA, type: "system", title: "former" }, { teamId: teamB, type: "system", title: "current" },
				{ teamId: null, type: "announcement", title: "broadcast" }, { teamId: null, type: "system", title: "legacy" },
			].map(row => ({ ...row, userId, message: row.title, id: `${userId}-${row.title}` })) });
			await tx.teamMember.update({ where: { userId }, data: { teamId: teamB } });
		});
	});
	afterAll(async () => {
		await prisma.user.deleteMany({ where: { id: userId } });
		await prisma.identityTemplate.deleteMany({ where: { id: userId } });
		await prisma.team.deleteMany({ where: { id: { in: [teamA, teamB] } } });
		await prisma.$disconnect();
	});

	it("uses the new customer for page, API and socket counts and changes only visible rows", async () => {
		expect((await listUserNotifications(userId)).map(row => row.title).sort()).toEqual(["broadcast", "current"]);
		expect(await getUnreadCount(session)).toBe(2);
		expect(await getVisibleNotificationForPush(userId, `${userId}-former`)).toBeNull();
		expect(await getVisibleNotificationForPush(userId, `${userId}-broadcast`)).toMatchObject({ title: "broadcast" });
		expect((await readUnreadCount(userId)).count).toBe(2);
		await expect(markAsRead(`${userId}-former`, session)).rejects.toThrow();
		await expect(deleteNotification(`${userId}-legacy`, session)).rejects.toThrow();
		expect((await markAllAsRead(session)).count).toBe(2);
		expect((await readUnreadCount(userId)).count).toBe(0);
		const unread = await prisma.notification.findMany({ where: { userId, isRead: false }, select: { title: true } });
		expect(unread.map(row => row.title).sort()).toEqual(["former", "legacy"]);
	});

	it.each([false, true])("lists what is unread before newer rows that are read, for the bell (admin %s)", async admin => {
		const viewer = { ...session, roles: admin ? ["admin" as const] : [] };
		const prefix = userId + "-bell-";
		const row = (key: string, day: number, isRead: boolean) => ({
			id: prefix + key, userId, teamId: teamB, type: "system", title: key, message: key, isRead, createdAt: new Date(Date.UTC(2099, 0, day)),
		});
		try {
			await prisma.notification.createMany({ data: [row("old-unread", 1, false), row("read", 2, true), row("new-unread", 3, false), row("newest-read", 4, true)] });
			const { notifications } = await readInboxPage(viewer, { limit: 4, offset: 0, unreadFirst: "1" });
			const titles = notifications.map(n => n.title).filter(title => /read$/.test(title));
			expect(titles.slice(0, 2)).toEqual(["new-unread", "old-unread"]);
			expect((await readInboxPage(viewer, { limit: 2, offset: 0 })).notifications.map(n => n.title)).toEqual(["newest-read", "new-unread"]);
		} finally {
			await prisma.notification.deleteMany({ where: { userId, id: { startsWith: prefix } } });
		}
	});

	it.each([false, true])("pages across ties, inserts and a deleted boundary (admin %s)", async admin => {
		const viewer = { ...session, roles: admin ? ["admin" as const] : [] };
		const prefix = userId + "-page-";
		const createdAt = new Date("2099-01-01T00:00:00Z");
		const row = (key: string) => ({
			id: prefix + key, userId, teamId: teamB, type: "system", title: key, message: key, createdAt,
		});
		const query = { limit: 2, offset: 0 };
		try {
			await prisma.notification.createMany({ data: ["a", "b", "c", "d"].map(row) });
			const first = await readInboxPage(viewer, query);
			expect(first.notifications.map(n => n.title)).toEqual(["d", "c"]);
			const last = first.notifications.at(-1)!;
			await prisma.notification.delete({ where: { id: last.id } });
			await prisma.notification.createMany({ data: ["e", "f", "g", "h"].map(row) });
			const second = await readInboxPage(viewer, { ...query, cursorId: last.id, cursorCreatedAt: last.createdAt });
			expect(second.notifications.map(n => n.title)).toEqual(["b", "a"]);
			for (const item of [...first.notifications, ...second.notifications]) {
				expect(item).toMatchObject({ teamId: teamB, teamName: teamB, createdAt: createdAt.toISOString() });
			}
		} finally {
			await prisma.notification.deleteMany({ where: { userId, id: { startsWith: prefix } } });
		}
	});

	it("returns the one stored notification for concurrent attempts with the same delivery id", async () => {
		const id = userId + "-step";
		const send = () => createNotification({ userId, teamId: teamB, type: "playbook", title: "step", message: "done" }, id);
		const rows = await Promise.all([send(), send()]);
		expect(rows.map((row) => row.id)).toEqual([id, id]);
		expect(await prisma.notification.count({ where: { userId, type: "playbook" } })).toBe(1);
		const { pushNotification } = await import("@/lib/notification/publisher");
		expect(pushNotification).toHaveBeenCalledOnce();
	});
	it("revokes an existing incident notification from the inbox, unread count and socket", async () => {
		const id = userId + "-incident";
		await prisma.server.create({ data: { id, teamId: teamB, name: id, username: "test", host: "localhost", tags: [] } });
		await prisma.alertRule.create({ data: { id, teamId: teamB, name: id, metric: "cpu_usage", operator: "gt", threshold: 80 } });
		try {
			await prisma.alertIncident.create({ data: { id, ruleId: id, serverId: id, serverName: id, fingerprint: id, metric: "cpu_usage", operator: "gt", threshold: 80, value: 95, title: "CPU", message: "High" } });
			await prisma.notification.create({ data: { id, userId, teamId: teamB, type: "server_alert", actionUrl: `/alert-rules?incident=${id}`, title: "CPU", message: "High" } });
			const count = await getUnreadCount(session);
			expect(await getVisibleNotificationForPush(userId, id)).toMatchObject({ id });
			await prisma.userServerAccess.create({ data: { userId, serverId: id, canRead: false } });
			expect(await getVisibleNotificationForPush(userId, id)).toBeNull();
			expect((await listUserNotifications(session)).some((row) => row.id === id)).toBe(false);
			expect(await getUnreadCount(session)).toBe(count - 1);
			expect((await readUnreadCount(userId)).count).toBe(count - 1);
		} finally {
			await prisma.alertRule.delete({ where: { id } });
			await prisma.server.delete({ where: { id } });
		}
	});

});
