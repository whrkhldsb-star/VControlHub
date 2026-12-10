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

import { CAPACITY_RULE_DEFAULTS, USAGE_RULE_DEFAULTS } from "@/app/alert-rules/create-rule-form";
import { isCapacityMetric } from "@/app/alert-rules/alert-rule-types";
import { testOutcome } from "@/app/alert-rules/use-alert-rule-actions";
import { ACTIVE_BACKUP_STATUSES, isActiveBackupStatus } from "@/app/backups/backup-status";
import { buildRestoreRunbook } from "@/app/backups/restore-backup-button";
import { buildItsmConnectionUpdate } from "@/app/itsm/itsm-connection-form";
import { isSettleableEvent } from "@/app/itsm/itsm-page-client";
import { incidentOwnership } from "@/lib/alert/incident-visibility";
import { acknowledgeAlertIncident, hasAlertOnCallDuty } from "@/lib/alert/incidents";
import { testAlertRule } from "@/lib/alert/service";
import { budgetAlertActionUrl, budgetDeliveryPeriodKey } from "@/lib/cost/budget-deliveries";
import { openIncidentSummary } from "@/lib/dashboard/attention-queries";
import { ConflictError } from "@/lib/errors";
import * as alertCopy from "@/lib/i18n/dictionaries/alert-rules-page";
import * as backupsCopy from "@/lib/i18n/dictionaries/backups-page";
import * as itsmCopy from "@/lib/i18n/dictionaries/itsm-page";
import * as notificationCopy from "@/lib/i18n/dictionaries/notification-messages";
import * as opsCopy from "@/lib/i18n/dictionaries/ops-hardening-api";
import * as ticketCopy from "@/lib/i18n/dictionaries/tickets-detail";
import { listItsmEvents } from "@/lib/itsm/service-connections";
import { reconcileDelivery } from "@/lib/itsm/service-outbound";
import type { ItsmConnectionRecord } from "@/lib/itsm/types";
import { localizeNotification, type NotificationMessageCode } from "@/lib/notification/message";
import { ticketNoticeRecipients } from "@/lib/ticket/notify";
import { SLA_DURATIONS_MS, ticketSlaUpdate } from "@/lib/ticket/sla";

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
vi.mock("@/lib/itsm/outbox", () => ({ ...outbox, ITSM_OUTBOUND_JOB_TYPE: "itsm.outbound" }));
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
vi.mock("@/lib/audit/service", () => ({ auditUserAction: audit }));
// The real guard authenticates; here it only hands the handler the session under test.
vi.mock("@/lib/http/api-guard", () => ({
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

const root = path.resolve(__dirname, "../../..");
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

describe("S4-P1-1: an ambiguous or failed ITSM delivery can be settled from the page", () => {
	const head = {
		id: "evt_1", connectionId: "conn_1", teamId: "team_a", ticketId: "tk_1", ownerBound: true, direction: "outbound",
		eventType: "ticket.updated", externalId: "ext_1", errorMessage: "HTTP 400", createdAt: new Date("2026-11-01T00:00:00Z"),
		payload: { snapshot: { ticketId: "tk_1" }, sequence: 1, predecessor: null },
	};
	const session = { ...operator, roles: ["operator" as const] };

	beforeEach(() => {
		db.team.findFirst.mockResolvedValue(null);
		db.$queryRaw.mockResolvedValue([{ id: "team_a", name: "A", slug: "a", deletedAt: null }]);
		db.itsmEvent.update.mockImplementation(async ({ data }: { data: { status: string; payload: object } }) => ({ ...head, ...data }));
	});

	it("marks a refused (error) event as received, which lets the events queued behind it go out", async () => {
		// A receiver that keeps refusing one event used to hold every later change of the ticket: "send
		// again" was the only decision the API took for an error row.
		const queued = { ...head, id: "evt_2", status: "pending", payload: { ...head.payload, predecessor: "evt_1" } };
		db.itsmEvent.findFirst
			.mockResolvedValueOnce({ id: "evt_1", teamId: "team_a" })
			.mockResolvedValueOnce({ ...head, status: "error" })
			.mockResolvedValueOnce(queued);

		await expect(reconcileDelivery(session as never, "evt_1", true)).resolves.toEqual({ id: "evt_1", status: "ok" });

		expect(db.itsmEvent.update).toHaveBeenCalledWith(expect.objectContaining({
			where: { id: "evt_1" },
			data: expect.objectContaining({ status: "ok", errorMessage: null, payload: expect.objectContaining({ reconciledBy: "u_ops" }) }),
		}));
		// The stream moves on with the event behind it.
		expect(outbox.scheduleDelivery).toHaveBeenCalledWith(db, queued);
	});

	it("queues an unknown event again when the receiver does not have it", async () => {
		db.itsmEvent.findFirst
			.mockResolvedValueOnce({ id: "evt_1", teamId: "team_a" })
			.mockResolvedValueOnce({ ...head, status: "unknown" });

		await expect(reconcileDelivery(session as never, "evt_1", false)).resolves.toEqual({ id: "evt_1", status: "pending" });
		expect(outbox.scheduleDelivery).toHaveBeenCalledWith(db, expect.objectContaining({ id: "evt_1", status: "pending" }));
	});

	it("still refuses an event that is already settled", async () => {
		db.itsmEvent.findFirst
			.mockResolvedValueOnce({ id: "evt_1", teamId: "team_a" })
			.mockResolvedValueOnce({ ...head, status: "ok" });
		await expect(reconcileDelivery(session as never, "evt_1", true)).rejects.toBeInstanceOf(ConflictError);
		expect(db.itsmEvent.update).not.toHaveBeenCalled();
	});

	it("lists the deliveries that wait for an operator, oldest first and however old, without the ones still retrying", async () => {
		// The page's log shows the last 30 events newest first: the head of a stream stalled last week was
		// below it, so there was nothing to click.
		const row = (id: string, status: string) => ({ ...head, id, status });
		db.itsmEvent.findMany.mockResolvedValue([row("evt_old", "unknown"), row("evt_retrying", "error"), row("evt_failed", "error")]);
		outbox.eventsWithQueuedDelivery.mockResolvedValue(new Set(["evt_retrying"]));

		const events = await listItsmEvents({ needsAttention: true, limit: 100, session });

		expect(events.map((event) => event.id)).toEqual(["evt_old", "evt_failed"]);
		expect(db.itsmEvent.findMany).toHaveBeenCalledWith(expect.objectContaining({
			where: expect.objectContaining({ direction: "outbound", status: { in: ["unknown", "error"] }, ticketId: { not: null }, teamId: "team_a" }),
			orderBy: { createdAt: "asc" },
		}));
	});

	it("offers the two decisions on outbound ticket events only", () => {
		expect(isSettleableEvent({ direction: "outbound", status: "unknown", ticketId: "tk_1" })).toBe(true);
		expect(isSettleableEvent({ direction: "outbound", status: "error", ticketId: "tk_1" })).toBe(true);
		// A connection test has no ticket stream behind it; an inbound rejection is not ours to resend.
		expect(isSettleableEvent({ direction: "outbound", status: "error", ticketId: null })).toBe(false);
		expect(isSettleableEvent({ direction: "inbound", status: "error", ticketId: "tk_1" })).toBe(false);
		expect(isSettleableEvent({ direction: "outbound", status: "pending", ticketId: "tk_1" })).toBe(false);
	});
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
		expect(text("src/lib/alert/incidents.ts")).toContain("actionUrl: `/alert-rules?incident=${");
	});
});

describe("S4-P2-3: a deadline given on reopening or re-prioritising starts then", () => {
	const now = new Date("2026-11-20T12:00:00Z");

	it("counts a reopened ticket's SLA from the reopening", () => {
		// Closed three weeks ago: counted from its creation the deadline was long past, and the next sweep
		// raised the priority and notified every ticket manager.
		expect(ticketSlaUpdate({ status: "CLOSED", priority: "NORMAL" }, { status: "OPEN" }, now)).toEqual({
			slaDueAt: new Date(now.getTime() + SLA_DURATIONS_MS.NORMAL!), escalatedAt: null, escalatedTo: null,
		});
		expect(ticketSlaUpdate({ status: "RESOLVED", priority: "HIGH" }, { status: "IN_PROGRESS" }, now).slaDueAt)
			.toEqual(new Date("2026-11-20T20:00:00Z"));
	});

	it("counts a new priority's SLA from the change", () => {
		expect(ticketSlaUpdate({ status: "OPEN", priority: "NORMAL" }, { priority: "URGENT" }, now).slaDueAt)
			.toEqual(new Date("2026-11-20T14:00:00Z"));
	});

	it("leaves the deadline alone when nothing about it changed, or the ticket is finished", () => {
		expect(ticketSlaUpdate({ status: "OPEN", priority: "NORMAL" }, { status: "IN_PROGRESS" }, now)).toEqual({});
		expect(ticketSlaUpdate({ status: "OPEN", priority: "NORMAL" }, { priority: "NORMAL" }, now)).toEqual({});
		expect(ticketSlaUpdate({ status: "IN_PROGRESS", priority: "NORMAL" }, { status: "RESOLVED", priority: "URGENT" }, now)).toEqual({});
	});
});

describe("S4-P2-4: a capacity-forecast rule starts from the direction that alarms", () => {
	it("defaults days-remaining metrics to “at most 14 days”, usage metrics to “at least 85”", () => {
		expect(CAPACITY_RULE_DEFAULTS).toEqual({ operator: "lte", threshold: 14 });
		expect(USAGE_RULE_DEFAULTS).toEqual({ operator: "gte", threshold: 85 });
		for (const metric of ["capacity_cpu_days", "capacity_mem_days", "capacity_disk_days"]) expect(isCapacityMetric(metric)).toBe(true);
		for (const metric of ["cpu_usage", "disk_usage", "server_offline", "load_avg"]) expect(isCapacityMetric(metric)).toBe(false);
	});
});

describe("S4-P2-5: passing the limit is told apart from passing the warning threshold", () => {
	it("files the two stages of one period under separate receipts and addresses", () => {
		expect(budgetDeliveryPeriodKey("2026-11-01", "threshold")).toBe("2026-11-01");
		expect(budgetDeliveryPeriodKey("2026-11-01", "exhausted")).toBe("2026-11-02");
		expect(budgetAlertActionUrl("b1", "2026-11-01", "threshold")).toBe("/cost-summary?budget=b1&periodStart=2026-11-01");
		expect(budgetAlertActionUrl("b1", "2026-11-01", "exhausted")).toBe("/cost-summary?budget=b1&periodStart=2026-11-01&stage=exhausted");
	});
});

describe("S4-P2-6: the people on a ticket hear about it", () => {
	it("tells the creator and the assignee, never the one who made the change", () => {
		const ticket = { createdBy: "u_creator", assigneeId: "u_assignee" };
		expect(ticketNoticeRecipients(ticket, "u_manager")).toEqual(["u_creator", "u_assignee"]);
		expect(ticketNoticeRecipients(ticket, "u_assignee")).toEqual(["u_creator"]);
		// A new assignee gets the assignment notice, not also the status one of the same update.
		expect(ticketNoticeRecipients(ticket, "u_manager", ["u_assignee"])).toEqual(["u_creator"]);
		expect(ticketNoticeRecipients({ createdBy: "u_creator", assigneeId: "u_creator" }, null)).toEqual(["u_creator"]);
		expect(ticketNoticeRecipients({ createdBy: "u_creator", assigneeId: null }, "u_creator")).toEqual([]);
	});

	it("has copy for every new notice in both languages", () => {
		const codes: NotificationMessageCode[] = ["ticketAssigned", "ticketStatusChanged", "ticketCommented", "costBudgetExhausted"];
		const params = { title: "Disk full", author: "Ada", fromKey: "ticketsDetail.status.OPEN", toKey: "ticketsDetail.status.RESOLVED", budget: "VPS", used: "120.00", currency: "CNY", percent: 120, limit: "100.00", threshold: 80 };
		for (const [dictionary, copy] of [[notificationCopy.en, ticketCopy.en], [notificationCopy.zh, ticketCopy.zh]] as const) {
			const translate = (key: string, vars?: Record<string, string | number>) =>
				(dictionary[key] ?? copy[key] ?? key).replace(/\{(\w+)\}/g, (_match, name: string) => String(vars?.[name] ?? `{${name}}`));
			for (const code of codes) {
				const rendered = localizeNotification({ title: "stored", message: "stored", messageCode: code, messageParams: params }, translate);
				expect(rendered.title).not.toBe("stored");
				expect(rendered.message).not.toBe("stored");
				expect(`${rendered.title} ${rendered.message}`).not.toMatch(/\{\w+\}/);
			}
		}
		expect(localizeNotification({ title: "", message: "", messageCode: "ticketStatusChanged", messageParams: params },
			(key, vars) => (notificationCopy.en[key] ?? ticketCopy.en[key] ?? key).replace(/\{(\w+)\}/g, (_m, name: string) => String(vars?.[name]))).message)
			.toBe("Ticket “Disk full” moved from Open to Resolved.");
	});
});

describe("S4-P2-7: an ITSM connection is edited without retyping what it already holds", () => {
	const connection: ItsmConnectionRecord = {
		id: "conn_1", name: "Ops hook", provider: "generic_webhook", direction: "bidirectional", enabled: true,
		config: { webhookConfigured: true, webhookHost: "hooks.example.com", idempotentDelivery: true, defaultPriority: "HIGH", defaultCategory: "infra", createOnInbound: false, workspace: "ops" },
		hasCredentials: true, teamId: "team_a", lastOutboundAt: null, lastInboundAt: null, lastError: null, createdById: "u1",
		createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
	};
	const blank = { name: "Ops hook v2", provider: "generic_webhook" as const, direction: "outbound" as const, webhookUrl: "", chatId: "", webhookSecret: "", botToken: "", workspace: "ops", createOnInbound: false };

	it("sends no secret that was left blank, and gives back the settings the form does not show", () => {
		expect(buildItsmConnectionUpdate(connection, blank)).toEqual({
			name: "Ops hook v2",
			direction: "outbound",
			// No `credentials`, no `webhookUrl`: the API keeps what is stored.
			config: { idempotentDelivery: true, defaultPriority: "HIGH", defaultCategory: "infra", workspace: "ops", createOnInbound: false },
		});
	});

	it("rotates exactly the secret that was typed", () => {
		const body = buildItsmConnectionUpdate(connection, { ...blank, webhookSecret: " new-secret ", webhookUrl: " https://hooks.example.com/v2 " });
		expect(body.credentials).toEqual({ webhookSecret: "new-secret" });
		expect(body.config).toMatchObject({ webhookUrl: "https://hooks.example.com/v2" });
		// A bot token typed into a webhook connection's hidden field is not sent.
		expect(buildItsmConnectionUpdate(connection, { ...blank, botToken: "123:abc" })).not.toHaveProperty("credentials");
		expect(buildItsmConnectionUpdate({ ...connection, provider: "telegram" }, { ...blank, botToken: "123:abc", chatId: "-100" }))
			.toMatchObject({ credentials: { botToken: "123:abc" }, config: { chatId: "-100" } });
	});
});

describe("S4-P2-8: an anonymous caller cannot spend an inbound connection's budget", () => {
	it("charges the connection's bucket from onVerified, after the signature has passed", () => {
		const route = text("src/app/api/itsm/inbound/[connectionId]/route.ts");
		const preAuth = route.slice(route.indexOf("const [preAuthLimit, ipLimit]"), route.indexOf("readRequestBodyBuffer(request"));
		expect(preAuth).toContain("itsm-inbound:preauth:");
		expect(preAuth).toContain("itsm-inbound:ip:");
		expect(preAuth).not.toContain("itsm-inbound:conn:");
		expect(route.slice(route.indexOf("onVerified: async"))).toContain("itsm-inbound:conn:");
		// The service calls it only once the signature and the replay check have passed.
		const service = text("src/lib/itsm/service-inbound.ts");
		expect(service.indexOf("await input.onVerified?.()")).toBeGreaterThan(service.indexOf("throw new ForbiddenError(authOutcome.error)"));
	});
});

describe("S4-P2-9 / S4-P2-10: releases and upgrades go through the migration gates, with a dump first", () => {
	const scripts = ["docker-entrypoint.sh", "deploy.sh", "deploy/upgrade.sh"];

	it("keeps the shell scripts and the workflow LF-only in the repository", () => {
		// Read from the index: the working tree of a Windows checkout may hold CRLF for the workflow.
		for (const file of scripts) expect(text(file)).not.toContain("\r");
	});

	it("verifies the migration chain and schema drift before a release is published", () => {
		const workflow = text(".github/workflows/release.yml").replace(/\r\n/g, "\n");
		const publish = workflow.indexOf("gh release create");
		const chain = workflow.indexOf("npx prisma migrate deploy");
		const drift = workflow.indexOf("npx prisma migrate diff");
		expect(chain).toBeGreaterThan(0);
		expect(drift).toBeGreaterThan(chain);
		expect(publish).toBeGreaterThan(drift);
		expect(workflow).toContain("--from-migrations prisma/migrations");
		expect(workflow).toContain("--to-schema prisma/schema.prisma");
		expect(workflow).toContain("SHADOW_DATABASE_URL:");
		// Same gate as ci.yml: structural drift fails the job.
		const ci = text(".github/workflows/ci.yml").replace(/\r\n/g, "\n");
		const gate = "grep -E '^\\s*\\[(\\*|\\+|-)\\]' drift-report.txt";
		expect(ci).toContain(gate);
		expect(workflow).toContain(gate);
	});

	it("dumps the database before the container applies pending migrations", () => {
		const entrypoint = text("docker-entrypoint.sh");
		const startup = entrypoint.slice(entrypoint.indexOf("run_startup_migrations() {"));
		const snapshot = startup.indexOf("if ! pre_migrate_backup; then");
		expect(snapshot).toBeGreaterThan(0);
		expect(snapshot).toBeLessThan(startup.indexOf("./node_modules/.bin/prisma migrate deploy"));
		// Refused: the lock is given back and the start fails, before any migration.
		expect(startup.slice(snapshot, startup.indexOf("./node_modules/.bin/prisma migrate deploy"))).toMatch(/release_migration_lock\n\s+return 1\n\s+fi/);
		expect(entrypoint).toContain('snapshot="${backup_dir}/pre-migrate-$(date -u +%Y%m%dT%H%M%SZ).sql.gz"');
		expect(entrypoint).toContain('[ "${SKIP_PRE_MIGRATE_BACKUP:-false}" = "true" ]');
		// Only when there is something to apply to a database that already holds data.
		expect(entrypoint).toContain('[ "${state}" = "pending" ] || return 0');
		// A failed dump stops the start: the migrations do not run without it.
		expect(entrypoint).toMatch(/node scripts\/backup\.mjs "\$\{snapshot\}" \|\| \{[\s\S]*?return 1\n {2}\}/);
		// What the snapshot runs is in the image.
		expect(text("Dockerfile")).toContain("/app/scripts/backup.mjs");
	});

	it("dumps the database before deploy.sh applies pending migrations", () => {
		const deploy = text("deploy.sh");
		const dump = deploy.indexOf('pre-migrate-$(date -u +%Y%m%dT%H%M%SZ).sql.gz');
		expect(dump).toBeGreaterThan(0);
		expect(dump).toBeLessThan(deploy.indexOf('sudo -u "$APP_USER" npx prisma migrate deploy'));
		expect(deploy).toContain('if [ "${SKIP_PRE_MIGRATE_BACKUP:-false}" = "true" ]; then');
		expect(deploy).toContain('"$APP_DIR/deploy/backup.sh" "$pre_migrate_dump" || {');
	});

	it("says when an upgrade follows a branch, and can follow published releases instead", () => {
		const upgrade = text("deploy/upgrade.sh");
		// Existing automation keeps working: the default is unchanged.
		expect(upgrade).toContain('UPGRADE_REF="${UPGRADE_REF:-main}"');
		expect(upgrade).toContain("if [[ ${UPGRADE_REF} == latest-release ]]; then");
		expect(upgrade).toContain("ls-remote --tags --refs --sort=-v:refname origin 'v*'");
		expect(upgrade).toContain("Set UPGRADE_REF=latest-release (or a tag such as v1.4.0) to install published releases only.");
		expect(upgrade.indexOf("resolve_upgrade_ref\n      git_app fetch origin")).toBeGreaterThan(0);
		// The dump before the migrations was already there; it stays.
		expect(upgrade).toContain('output="${BACKUP_DIR}/pre-upgrade-${stamp}.sql.gz"');
	});
});

describe("S4-P2-11: a running backup is followed without reloading the page", () => {
	it("keeps the page refreshing while a record is queued or running, and only then", () => {
		expect([...ACTIVE_BACKUP_STATUSES]).toEqual(["PENDING", "RUNNING"]);
		for (const status of ["COMPLETED", "FAILED", "VOIDED", "REJECTED"]) expect(isActiveBackupStatus(status)).toBe(false);
		expect(text("src/app/backups/page.tsx")).toContain("<BackupsAutoRefresh active={backups.some((backup) => isActiveBackupStatus(backup.status))} />");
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

	it("lets an anonymous status answer be cached for seconds, not minutes", () => {
		const route = text("src/app/api/status/route.ts");
		expect(route).toContain('{ maxAge: 15, staleWhileRevalidate: 30, visibility: "public" as const }');
		expect(route).not.toContain("longLivedPublic");
	});

	it("copies the offline restore runbook as one text", () => {
		expect(buildRestoreRunbook([
			{ label: "Stop services", command: "systemctl stop vch" },
			{ label: "Restore", command: "node scripts/restore.mjs backup.tar.gz" },
		])).toBe("# 1. Stop services\nsystemctl stop vch\n\n# 2. Restore\nnode scripts/restore.mjs backup.tar.gz\n");
	});

	it("marks a notification read when its link is followed, and names a ticket's priority selector", () => {
		const list = text("src/app/notifications/notification-list-client.tsx");
		expect(list).toContain("if (!n.isRead) onOpened(n.id);");
		expect(list).toContain("keepalive: true");
		const detail = text("src/app/tickets/[id]/ticket-detail-client.tsx");
		expect(detail).toContain('id="ticket-priority"');
		expect(detail).toContain("body: JSON.stringify({ priority: newPriority })");
	});
});

describe("copy added by the wave exists in both languages", () => {
	const dictionaries = { alert: alertCopy, itsm: itsmCopy, ticket: ticketCopy, notification: notificationCopy, backups: backupsCopy, ops: opsCopy };
	const added = {
		alert: [
			"alertRulesPage.onCall.title", "alertRulesPage.onCall.body", "alertRulesPage.onCall.desc",
			"alertRulesPage.incidents.managedByPlatform", "alertRulesPage.incidents.managedByPlatformHint",
			"alertRulesPage.incidents.focusResolvedTitle", "alertRulesPage.incidents.focusResolvedAt", "alertRulesPage.incidents.focusResolved",
			"alertRulesPage.incidents.focusMissingTitle", "alertRulesPage.incidents.focusMissing",
			"alertRulesPage.toast.testSkipped", "alertRulesPage.createForm.thresholdDays", "alertRulesPage.createForm.capacityHint",
			"alertRulesPage.createForm.capacityOperatorWarning", "alertRulesPage.createForm.platformChannelsHint",
			"alertRulesPage.createForm.platformChannelsGranted", "alertRulesPage.condition.days",
		],
		itsm: [
			"itsmPage.action.edit", "itsmPage.action.markReceived", "itsmPage.action.resend", "itsmPage.backlog.blocked",
			"itsmPage.attention.title", "itsmPage.attention.body", "itsmPage.attention.listTitle", "itsmPage.attention.unknownConnection",
			"itsmPage.events.waitsOnEarlier", "itsmPage.edit.title", "itsmPage.edit.desc", "itsmPage.form.save", "itsmPage.form.updateError",
			"itsmPage.field.keepPlaceholder", "itsmPage.field.webhookUrlKeepHint", "itsmPage.field.webhookSecretKeepHint",
			"itsmPage.toast.updated", "itsmPage.toast.markedReceived", "itsmPage.toast.requeued", "itsmPage.toast.settleFailed",
		],
		ticket: ["ticketsDetail.priorityLabel", "ticketsDetail.priorityHint", "ticketsDetail.priorityUpdated", "ticketsDetail.error.priorityFailed"],
		notification: [
			"notification.costBudgetExhausted.title", "notification.costBudgetExhausted.message",
			"notification.ticketAssigned.title", "notification.ticketAssigned.message",
			"notification.ticketStatusChanged.title", "notification.ticketStatusChanged.message",
			"notification.ticketCommented.title", "notification.ticketCommented.message",
		],
		backups: [
			"backupsPage.create.queued", "backupsPage.create.queuedToast", "backupsPage.create.openTask",
			"backupsPage.restore.copyAll", "backupsPage.restore.copiedAll", "backupsPage.restore.copyAllHint",
		],
		ops: ["backend.alert.testInAppNoRecipients"],
	} satisfies Record<keyof typeof dictionaries, string[]>;

	it.each(Object.keys(added) as Array<keyof typeof added>)("%s", (name) => {
		for (const key of added[name]) {
			expect(dictionaries[name].zh[key], `zh ${key}`).toBeTruthy();
			expect(dictionaries[name].en[key], `en ${key}`).toBeTruthy();
		}
		expect(Object.keys(dictionaries[name].zh).sort()).toEqual(Object.keys(dictionaries[name].en).sort());
	});
});
