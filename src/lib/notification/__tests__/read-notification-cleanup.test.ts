import { readFileSync } from "node:fs";
import path from "node:path";

import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { db, audit, guard } = vi.hoisted(() => {
	const fn = () => vi.fn();
	return {
		db: {
			$queryRaw: fn(), $executeRaw: fn(), $transaction: fn(),
			shareLink: { findFirst: fn(), findMany: fn(), findUniqueOrThrow: fn(), updateMany: fn(), deleteMany: fn() },
			shareAccessLog: { findMany: fn() }, team: { findFirst: fn() },
			alertRule: { findFirst: fn(), findUnique: fn() },
			alertIncident: { findMany: fn() },
			mediaItem: { findMany: fn(), createMany: fn(), updateMany: fn(), deleteMany: fn() },
			fileEntry: { findMany: fn() },
			ticket: { findFirst: fn() },
			server: { findMany: fn() },
			commandRequest: { findMany: fn() },
			backupRecord: { findFirst: fn(), findUnique: fn(), updateMany: fn(), deleteMany: fn() },
			user: { count: fn(), findMany: fn() },
			job: { count: fn() },
			notification: { deleteMany: fn() },
			storageNode: { findMany: fn() },
			userStorageAccess: { findMany: fn() },
			deploymentRollbackRun: { findMany: fn() },
		},
		audit: vi.fn(),
		guard: { session: null as unknown },
	};
});

vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/concurrency/advisory-lock", async importOriginal => ({
	...await importOriginal<typeof import("@/lib/concurrency/advisory-lock")>(),
	acquireAdvisoryLock: vi.fn(async () => async () => undefined),
	tryAcquireAdvisoryLock: vi.fn(async () => async () => undefined),
	lockForTransaction: vi.fn(async () => undefined),
}));
vi.mock("@/lib/notification/service", () => ({
	createNotification: vi.fn(async () => ({})),
	createNotificationOnce: vi.fn(async () => undefined),
	announceStoredNotifications: vi.fn(async () => undefined),
	notificationContentData: vi.fn(() => ({})),
	deleteNotification: vi.fn(),
	getUnreadCount: vi.fn(async () => 0),
	listUserNotifications: vi.fn(async () => []),
	markAllAsRead: vi.fn(),
	markAsRead: vi.fn(),
	STORED_NOTIFICATION_SELECT: {},
}));
vi.mock("@/lib/notification/email", () => ({ sendAlertEmail: vi.fn() }));
vi.mock("@/lib/notification/telegram", () => ({ sendAlertTelegram: vi.fn() }));
vi.mock("@/lib/notification/operation-task-events", () => ({ publishOperationTasksUpdated: vi.fn() }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: audit, writeAuditLog: audit }));
// The real guard authenticates; here it only hands the handler the session under test.
vi.mock("@/lib/auth/api-guard", () => ({
	withApiRoute: vi.fn(async (request: Request, options: { bodySchema?: { safeParse: (raw: unknown) => { success: boolean; data?: unknown } } }, handler: (context: unknown) => Promise<Response>) => {
		let body: unknown;
		if (options.bodySchema) {
			const parsed = options.bodySchema.safeParse(await request.clone().json().catch(() => undefined));
			if (!parsed.success) return Response.json({ error: "VALIDATION_FAILED" }, { status: 400 });
			body = parsed.data;
		}
		try {
			return await handler({ session: guard.session, body });
		} catch (error) {
			return Response.json({ error: (error as Error).message }, { status: (error as { status?: number }).status ?? 500 });
		}
	}),
}));
vi.mock("@/lib/settings/request-locale", () => ({ requestLocale: vi.fn(async () => "zh") }));
const notificationsRoute = await import("@/app/api/notifications/route");

const ROOT = path.resolve(__dirname, "../../../..");
const text = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8");

/** The text of a `$queryRaw` tagged-template call, nested fragments included; values as `<value>`. */
function sqlText(call: unknown[]): string {
	const render = (value: unknown): string => {
		if (value && typeof value === "object" && "strings" in value && "values" in value) {
			const fragment = value as Prisma.Sql;
			return fragment.strings.map((part, index) => part + (index < fragment.values.length ? render(fragment.values[index]) : "")).join("");
		}
		return `<${String(value)}>`;
	};
	const [strings, ...values] = call as [ReadonlyArray<string>, ...unknown[]];
	return strings.map((part, index) => part + (index < values.length ? render(values[index]) : "")).join("").replace(/\s+/g, " ");
}

const admin = { userId: "u_admin", roles: ["admin" as const], currentTeamId: null };
const customerManager = { userId: "u_ops", roles: ["operator" as const], currentTeamId: "team_a" };

beforeEach(() => {
	vi.clearAllMocks();
	db.$transaction.mockImplementation(async (arg: unknown) => (typeof arg === "function" ? (arg as (tx: typeof db) => unknown)(db) : Promise.all(arg as unknown[])));
});

describe("S4-9: notifications read and kept current", () => {
	it("deletes the read notifications of the caller's inbox, and nothing unread", async () => {
		guard.session = customerManager;
		db.$executeRaw.mockResolvedValueOnce(4);
		const response = await notificationsRoute.PATCH(new Request("https://hub.test/api/notifications", { method: "PATCH", body: JSON.stringify({ action: "deleteRead" }) }));
		await expect(response.json()).resolves.toEqual({ success: true, deleted: 4 });
		const statement = sqlText(db.$executeRaw.mock.calls[0]!);
		expect(statement).toContain(`AND n."isRead"`);
		expect(statement).toContain(`n."userId" = <u_ops>`);
		expect(audit).toHaveBeenCalledWith("u_ops", "notification.delete", { scope: "read", deleted: 4 }, undefined, "team_a");

		guard.session = admin;
		db.notification.deleteMany.mockResolvedValueOnce({ count: 2 });
		await notificationsRoute.PATCH(new Request("https://hub.test/api/notifications", { method: "PATCH", body: JSON.stringify({ action: "deleteRead" }) }));
		expect(db.notification.deleteMany).toHaveBeenCalledWith({ where: { userId: "u_admin", isRead: true } });
	});

	it("moves relative times on while the page is open", () => {
		expect(text("src/app/notifications/notification-list-client.tsx")).toContain("window.setInterval(() => setNowMs(Date.now()), 60_000)");
	});
});
