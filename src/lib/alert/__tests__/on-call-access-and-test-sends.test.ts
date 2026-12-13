/**
 * Fable UX audit, Wave 3A: alerts, ITSM, tickets, cost, notifications, backups and the release/upgrade paths.
 *
 * Each block names the finding it pins. The services run for real against a mocked database, so what is asserted
 * is the rule (who may see and acknowledge what, what a deadline is counted from, what is charged to whom), not a
 * mock's return value. The domain suites next to each service hold the longer scenarios; this file is the index
 * of what the wave changed.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { testOutcome } from "@/app/alert-rules/use-alert-rule-actions";
import { incidentOwnership } from "@/lib/alert/incident-visibility";
import { acknowledgeAlertIncident, hasAlertOnCallDuty } from "@/lib/alert/incidents";
import { testAlertRule } from "@/lib/alert/service";
import { openIncidentSummary } from "@/lib/dashboard/attention-queries";

const { db, outbox, guard, audit } = vi.hoisted(() => {
	const fn = () => vi.fn();
	return {
		db: {
			$queryRaw: fn(), $executeRaw: fn(), $transaction: fn(),
			alertRule: { findFirst: fn(), findUnique: fn() },
			alertIncident: { findMany: fn() },
			itsmEvent: { findFirst: fn(), findMany: fn(), findUnique: fn(), update: fn() },
			team: { findFirst: fn(), findMany: fn() },
			user: { findMany: fn() },
			server: { findMany: fn() },
			userServerAccess: { findFirst: fn() },
		},
		outbox: {
			scheduleDelivery: vi.fn(), lockOutboundStream: vi.fn(), readTicketSnapshot: vi.fn(), reconcileLegacyDestination: vi.fn(),
			enqueueTicketEvent: vi.fn(), listOutboundBacklog: vi.fn(), eventsWithQueuedDelivery: vi.fn(),
		},
		guard: { session: null as unknown },
		audit: vi.fn(),
	};
});

vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
	acquireAdvisoryLock: vi.fn(async () => async () => undefined),
	lockForTransaction: vi.fn(async () => undefined),
}));
vi.mock("@/lib/notification/service", () => ({
	createNotification: vi.fn(async () => ({})),
	createNotificationOnce: vi.fn(async () => undefined),
	announceStoredNotifications: vi.fn(async () => undefined),
	notificationContentData: vi.fn(() => ({})),
	STORED_NOTIFICATION_SELECT: {},
}));
vi.mock("@/lib/notification/email", () => ({ sendAlertEmail: vi.fn() }));
vi.mock("@/lib/notification/telegram", () => ({ sendAlertTelegram: vi.fn() }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: audit }));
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

const incidentsRoute = await import("@/app/api/alert-incidents/route");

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

const root = path.resolve(__dirname, "../../../..");
const text = (file: string) => readFileSync(path.join(root, file), "utf8");

const operator = { userId: "u_ops", username: "ops", roles: ["operator" as const], mustChangePassword: false, currentTeamId: "team_a" };
/** A customer account with no alert permission at all: only ever in reach through on-call duty. */
const onCall = { userId: "u_call", username: "call", roles: [] as never[], permissions: ["server:read" as const], mustChangePassword: false, currentTeamId: "team_a" };
const platformAdmin = { userId: "u_admin", username: "admin", roles: ["admin" as const], mustChangePassword: false, currentTeamId: null };

beforeEach(() => {
	vi.clearAllMocks();
	for (const group of Object.values(db)) {
		if (typeof group === "function") (group as ReturnType<typeof vi.fn>).mockReset();
		else for (const method of Object.values(group)) method.mockReset();
	}
	db.$transaction.mockImplementation(async (work: (tx: unknown) => unknown) => work(db));
	db.$queryRaw.mockResolvedValue([]);
	outbox.eventsWithQueuedDelivery.mockResolvedValue(new Set());
	outbox.listOutboundBacklog.mockResolvedValue(new Map());
	guard.session = operator;
});

describe("S4-P1-2: an account that is paged can open and acknowledge the incident", () => {
	const incident = {
		id: "inc_1", fingerprint: "fp", ruleId: "rule_1", serverId: "srv_1", serverName: "web-01", metric: "cpu_usage",
		operator: "gte", threshold: 90, value: 97, status: "OPEN", level: 1, title: "CPU", message: "m",
		acknowledgedAt: null, acknowledgedBy: null, escalatedAt: null, lastNotifiedAt: null, resolvedAt: null,
		pendingNotifyChannels: [], nextNotifyAt: null, lastNotifyError: null, createdAt: new Date("2026-11-01T00:00:00Z"),
		rule: { id: "rule_1", name: "cpu guard", escalationMinutes: 15, onCallUserIds: ["u_call"], teamId: "team_a" },
	};
	const get = () => incidentsRoute.GET(new Request("https://hub.test/api/alert-incidents"));
	const ack = () => incidentsRoute.POST(new Request("https://hub.test/api/alert-incidents", {
		method: "POST", headers: { "content-type": "application/json" },
		body: JSON.stringify({ incidentId: "inc_1", openedAt: incident.createdAt.toISOString() }),
	}));

	it("knows on-call duty from the rules of the account's own customer", async () => {
		db.alertRule.findFirst.mockResolvedValueOnce({ id: "rule_1" }).mockResolvedValueOnce(null);
		await expect(hasAlertOnCallDuty(onCall)).resolves.toBe(true);
		expect(db.alertRule.findFirst).toHaveBeenCalledWith({ where: { teamId: "team_a", onCallUserIds: { has: "u_call" } }, select: { id: true } });
		await expect(hasAlertOnCallDuty(onCall)).resolves.toBe(false);
		// No customer selected: there is no rule it could be on call for.
		await expect(hasAlertOnCallDuty({ ...onCall, currentTeamId: null })).resolves.toBe(false);
	});

	it("lists only the incidents of the rules that name the account on call", async () => {
		guard.session = onCall;
		db.alertRule.findFirst.mockResolvedValue({ id: "rule_1" });
		db.$queryRaw.mockResolvedValue([{ id: "inc_1" }]);
		db.alertIncident.findMany.mockResolvedValue([incident]);

		const res = await get();
		expect(res.status).toBe(200);
		const { incidents } = await res.json() as { incidents: Array<Record<string, unknown>> };
		expect(incidents).toEqual([expect.objectContaining({ id: "inc_1", canAcknowledge: true, ownedByPlatform: false })]);

		const listed = sqlText(db.$queryRaw.mock.calls.at(-1)!);
		expect(listed).toContain(`r."teamId" = <team_a> AND <u_call> = ANY(COALESCE(r."onCallUserIds", '{}'))`);
	});

	it("leaves an alert manager's list unnarrowed", async () => {
		db.$queryRaw.mockResolvedValue([{ id: "inc_1" }]);
		db.alertIncident.findMany.mockResolvedValue([incident]);
		expect((await get()).status).toBe(200);
		expect(db.alertRule.findFirst).not.toHaveBeenCalled();
		expect(sqlText(db.$queryRaw.mock.calls.at(-1)!)).not.toContain("onCallUserIds");
	});

	it("refuses an account that neither manages alerts nor is on call", async () => {
		guard.session = onCall;
		db.alertRule.findFirst.mockResolvedValue(null);
		expect((await get()).status).toBe(403);
		expect(db.alertIncident.findMany).not.toHaveBeenCalled();
	});

	it("acknowledges within the on-call rules only, and answers “not found” for anything else", async () => {
		guard.session = onCall;
		const row = { id: "inc_1", status: "OPEN", createdAt: incident.createdAt, teamId: "team_a" };
		db.$queryRaw.mockResolvedValueOnce([row]).mockResolvedValueOnce([{ ...row, status: "ACKNOWLEDGED" }]);

		const res = await ack();
		expect(res.status).toBe(200);
		// Both the read and the write carry the duty: an id outside it is simply not there.
		for (const call of db.$queryRaw.mock.calls) {
			expect(sqlText(call)).toContain(`<u_call> = ANY(COALESCE(r."onCallUserIds", '{}'))`);
		}
		expect(audit).toHaveBeenCalledWith("u_call", "alert_incident.acknowledge", { incidentId: "inc_1", status: "ACKNOWLEDGED" }, undefined, "team_a");

		db.$queryRaw.mockReset().mockResolvedValue([]);
		expect((await ack()).status).toBe(404);
	});

	it("keeps rule administration behind notification:manage", () => {
		const rules = text("src/app/api/alert-rules/route.ts");
		expect(rules.match(/permission: "notification:manage"/g)).toHaveLength(5);
		expect(rules).not.toContain("requireAuth");
		// The page still names the permission that manages it (navigation is derived from this call).
		expect(text("src/app/alert-rules/page.tsx")).toContain('requirePagePermission("notification:manage"');
	});
});

describe("S4-P2-1: a customer is not offered an acknowledgement it can never give", () => {
	it("tells the page who may acknowledge and whose rule it is", () => {
		const customer = { roles: ["operator" as const], currentTeamId: "team_a" };
		expect(incidentOwnership(customer, { teamId: "team_a" })).toEqual({ canAcknowledge: true, ownedByPlatform: false });
		// A platform rule's incident on the customer's server: visible, not theirs to silence.
		expect(incidentOwnership(customer, { teamId: null })).toEqual({ canAcknowledge: false, ownedByPlatform: true });
		expect(incidentOwnership(customer, { teamId: "team_b" })).toEqual({ canAcknowledge: false, ownedByPlatform: false });
		expect(incidentOwnership({ roles: ["admin" as const], currentTeamId: "team_a" }, { teamId: null })).toEqual({ canAcknowledge: true, ownedByPlatform: true });
	});

	it("refuses a customer's acknowledgement of a platform rule and takes a platform administrator's", async () => {
		const row = { id: "inc_1", status: "OPEN", createdAt: new Date("2026-11-01T00:00:00Z"), teamId: null };
		db.$queryRaw.mockResolvedValue([row]);
		await acknowledgeAlertIncident({ incidentId: "inc_1", userId: "u_ops", session: operator });
		expect(sqlText(db.$queryRaw.mock.calls[0]!)).not.toContain(`OR r."teamId" IS NULL`);

		db.$queryRaw.mockClear();
		// An administrator working inside one customer still owns the platform's rules.
		await acknowledgeAlertIncident({ incidentId: "inc_1", userId: "u_admin", session: { ...platformAdmin, currentTeamId: "team_a" } });
		expect(sqlText(db.$queryRaw.mock.calls[0]!)).toContain(`(r."teamId" = <team_a> OR r."teamId" IS NULL) AND EXISTS`);
	});

	it("counts on the dashboard only what the account can clear", async () => {
		db.$queryRaw.mockResolvedValue([{ count: 2, title: "CPU", metric: "cpu_usage", serverName: "web-01" }]);

		await openIncidentSummary(operator);
		const customer = sqlText(db.$queryRaw.mock.calls[0]!);
		expect(customer).toContain(`(r."teamId" = <team_a>) AND EXISTS`);
		expect(customer).not.toContain(`OR r."teamId" IS NULL`);

		db.$queryRaw.mockClear();
		await openIncidentSummary({ ...platformAdmin, currentTeamId: "team_a" });
		expect(sqlText(db.$queryRaw.mock.calls[0]!)).toContain(`(r."teamId" = <team_a> OR r."teamId" IS NULL) AND EXISTS`);
	});
});

describe("S4-P2-2: the link in an alert notification leads to that incident", () => {
	it("reads ?incident= on the page and hands it to the incident list", () => {
		const page = text("src/app/alert-rules/page.tsx");
		expect(page).toContain("firstSearchParam((await searchParams)?.incident)");
		expect(page).toContain("focusIncidentId={focusIncidentId}");
		// The notices are written with exactly this address.
		expect(text("src/lib/alert/incident-delivery.ts")).toContain("actionUrl: `/alert-rules?incident=${");
	});
});

describe("Shard 4 polish", () => {
	it("calls a test send a success only when a channel took it", () => {
		expect(testOutcome([{ status: "sent" }, { status: "skipped" }])).toBe("sent");
		expect(testOutcome([{ status: "sent" }, { status: "failed" }])).toBe("failed");
		// Every channel skipped (no webhook address, a channel the customer may not use): nobody was told.
		expect(testOutcome([{ status: "skipped" }, { status: "skipped" }])).toBe("skipped");
		expect(testOutcome([])).toBe("skipped");
	});

	it("reports an in-app test with nobody to receive it as skipped, not as sent to 0 administrators", async () => {
		db.alertRule.findUnique.mockResolvedValue({ id: "rule_1", teamId: "team_a", name: "cpu", metric: "cpu_usage", threshold: 90, notifyChannels: ["in_app"], webhookUrl: null, serverIds: [], enabled: true });
		db.user.findMany.mockResolvedValue([]);
		const result = await testAlertRule("rule_1");
		expect(result.deliveries).toEqual([{ channel: "in_app", status: "skipped", message: expect.any(String) }]);
		expect(testOutcome(result.deliveries)).toBe("skipped");
	});

	it("stops waiting for unsent channels once a person has acknowledged", async () => {
		const row = { id: "inc_1", status: "OPEN", createdAt: new Date("2026-11-01T00:00:00Z"), teamId: "team_a" };
		db.$queryRaw.mockResolvedValueOnce([row]).mockResolvedValueOnce([{ ...row, status: "ACKNOWLEDGED" }]);
		await acknowledgeAlertIncident({ incidentId: "inc_1", userId: "u_ops", session: operator });
		const update = sqlText(db.$queryRaw.mock.calls[1]!);
		expect(update).toContain(`"nextNotifyAt" = NULL, "pendingNotifyChannels" = ARRAY[]::text[]`);
	});

	it("re-reads rules and incidents after “check now”, and forgets the last error when acknowledging", () => {
		const actions = text("src/app/alert-rules/use-alert-rule-actions.ts");
		expect(actions).toContain("await Promise.all([refresh(), loadIncidents()]);");
		const ackStart = actions.indexOf("const ackIncident = useCallback(");
		expect(actions.slice(ackStart, actions.indexOf("await csrfFetch(", ackStart))).toContain("setActionError(null);");
	});
});
