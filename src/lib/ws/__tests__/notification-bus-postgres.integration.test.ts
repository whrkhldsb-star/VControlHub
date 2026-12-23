// @vitest-environment node
import pg from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";

/**
 * Without Redis, notifications created by the standalone worker reach the
 * web server's WebSockets through PostgreSQL LISTEN/NOTIFY. Before, the
 * worker's in-process delivery had no sockets and the notice never arrived
 * until a page reload.
 */
import { getNotificationBus, resetNotificationBusForTests } from "@/lib/notification/bus";
import { getDeliverySnapshot } from "@/lib/logging/runtime-metrics";
import { INTERNAL_OPERATION_TASK_EVENT_TYPE, OPERATION_TASK_BUS_TARGET, publishOperationTasksUpdated } from "@/lib/notification/operation-task-events";
import { publishSessionSignout, publishUserSignoutAll, sessionTokenHash } from "../session-signout";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1" || Boolean(process.env.REDIS_URL))("notification bus over PostgreSQL LISTEN/NOTIFY", () => {
	afterAll(async () => {
		await getNotificationBus().stop();
		resetNotificationBusForTests();
		const { prisma } = await import("@/lib/db");
		await prisma.$disconnect();
	});

	it("delivers a notice published by another process", async () => {
		assertDisposableTestDatabase();
		const bus = getNotificationBus();
		expect(bus.mode).toBe("postgres");
		const delivered: Array<{ userId: string; message: unknown }> = [];
		await bus.start((userId, message) => delivered.push({ userId, message }));

		// "Another process": a plain NOTIFY on the channel, as the worker's publish sends.
		const { prisma } = await import("@/lib/db");
		const legacy = { userId: "u-worker", message: { type: "notification", data: { id: "n1", title: "backup done", message: "ok" } } };
		const payload = JSON.stringify(legacy);
		await prisma.$executeRaw`SELECT pg_notify('vch_notifications', ${payload})`;
		await vi.waitFor(() => expect(delivered).toEqual([legacy]), { timeout: 5_000 });

		// This process's own publish comes back through the same channel, once.
		bus.publish("u-web", { type: "unread_count" });
		await vi.waitFor(() => expect(delivered).toHaveLength(2), { timeout: 5_000 });
		expect(delivered[1]).toEqual({ userId: "u-web", message: { type: "unread_count" } });
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(delivered).toHaveLength(2);
	});

	it("announces a large protected notice with two NOTIFY calls and no publisher reads", async () => {
		assertDisposableTestDatabase();
		const { announceStoredNotifications } = await import("@/lib/notification/service");
		const bus = getNotificationBus();
		const delivered: unknown[] = [];
		await bus.start((userId, message) => delivered.push({ userId, message }));
		const text = "界".repeat(20_000);
		const queries = vi.spyOn(pg.Client.prototype, "query");
		try {
			await announceStoredNotifications([{
				id: "notice", userId: "recipient", teamId: "team", type: "command_failed", title: text, message: text,
				messageCode: "commandFailed", messageParams: { title: text }, actionUrl: "/requests", isRead: false, createdAt: new Date(),
			}]);
			await vi.waitFor(() => expect(delivered).toHaveLength(2), { timeout: 5_000 });
			const statements = queries.mock.calls.map(([query]) => typeof query === "string" ? query : (query as { text: string }).text);
			expect(statements).toEqual([expect.stringMatching(/^SELECT pg_notify\(/i), expect.stringMatching(/^SELECT pg_notify\(/i)]);
		} finally {
			queries.mockRestore();
		}
		expect(delivered).toEqual(expect.arrayContaining([
			{ userId: "recipient", message: { type: "notification", data: { id: "notice" } } },
			{ userId: "recipient", message: { type: "unread_count" } },
		]));
	});

	it("counts an oversized refresh once and delivers later scopes and sign-outs intact", async () => {
		assertDisposableTestDatabase();
		const bus = getNotificationBus();
		expect(bus.mode).toBe("postgres");
		const delivered: unknown[] = [];
		await bus.start((userId, message) => delivered.push({ userId, message }));
		const scope = {
			source: "sync", teamId: "t", ownerUserId: "u", sourceServerId: "a", targetServerId: "b",
			sourcePath: ("/" + "x".repeat(99)).repeat(40), targetPath: "/target",
		} as const;
		const failures = getDeliverySnapshot().in_app_ws.failure;
		publishOperationTasksUpdated({ ...scope, targetPath: scope.sourcePath });
		expect(getDeliverySnapshot().in_app_ws.failure).toBe(failures + 1);
		publishOperationTasksUpdated(scope);
		publishSessionSignout("u", "cookie");
		publishUserSignoutAll("u");
		await vi.waitFor(() => expect(delivered).toHaveLength(3), { timeout: 5_000 });
		expect(delivered).toEqual(expect.arrayContaining([
			{ userId: OPERATION_TASK_BUS_TARGET, message: { type: INTERNAL_OPERATION_TASK_EVENT_TYPE, ...scope } },
			{ userId: "u", message: { type: "session_signout", tokenHash: sessionTokenHash("cookie") } },
			{ userId: "u", message: { type: "session_signout", tokenHash: "*" } },
		]));
	});
});

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("unread count read time (PostgreSQL)", () => {
	it("stamps each count with when it was read, later reads later", async () => {
		const { readUnreadCount } = await import("@/lib/notification/service");
		const first = await readUnreadCount("no-such-user");
		const second = await readUnreadCount("no-such-user");
		expect(first.count).toBe(0);
		expect(BigInt(second.asOfUs)).toBeGreaterThan(BigInt(first.asOfUs));
		expect(Math.abs(Number(second.asOfUs) / 1000 - Date.now())).toBeLessThan(60_000);
	});
});
