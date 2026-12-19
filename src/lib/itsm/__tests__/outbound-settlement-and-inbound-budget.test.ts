import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isSettleableEvent } from "@/app/itsm/itsm-page-client";
import { ConflictError } from "@/lib/errors";
import { listItsmEvents } from "@/lib/itsm/service-connections";
import { reconcileDelivery } from "@/lib/itsm/service-outbound";

const { db, outbox, ticket, guard, audit } = vi.hoisted(() => {
	const fn = () => vi.fn();
	return {
		db: {
			$queryRaw: fn(), $executeRaw: fn(), $transaction: fn(),
			alertRule: { findFirst: fn(), findUnique: fn() },
			alertIncident: { findMany: fn() },
			itsmEvent: { findFirst: fn(), findMany: fn(), findUnique: fn(), update: fn() },
			itsmConnection: { count: fn() },
			team: { findFirst: fn(), findMany: fn() },
			user: { findMany: fn() },
			server: { findMany: fn() },
			userServerAccess: { findFirst: fn() },
		},
		outbox: { reconcileLegacyDestination: vi.fn(), listOutboundBacklog: vi.fn(), eventsWithQueuedDelivery: vi.fn(), legacyReviewEventIds: vi.fn() },
		ticket: { scheduleDelivery: vi.fn(), lockOutboundStream: vi.fn(), readTicketSnapshot: vi.fn(), enqueueTicketEvent: vi.fn() },
		guard: { session: null as unknown },
		audit: vi.fn(),
	};
});

vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/itsm/outbox", () => outbox);
vi.mock("@/lib/ticket", async (importOriginal) => ({
	...await importOriginal<typeof import("@/lib/ticket")>(), ...ticket, ITSM_OUTBOUND_JOB_TYPE: "itsm.outbound",
}));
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

const root = path.resolve(__dirname, "../../../..");
const text = (file: string) => readFileSync(path.join(root, file), "utf8");

const operator = { userId: "u_ops", username: "ops", roles: ["operator" as const], mustChangePassword: false, currentTeamId: "team_a" };

beforeEach(() => {
	vi.clearAllMocks();
	for (const group of Object.values(db)) {
		if (typeof group === "function") (group as ReturnType<typeof vi.fn>).mockReset();
		else for (const method of Object.values(group)) method.mockReset();
	}
	db.$transaction.mockImplementation(async (work: (tx: unknown) => unknown) => work(db));
	db.$queryRaw.mockResolvedValue([]);
	outbox.eventsWithQueuedDelivery.mockResolvedValue(new Set());
	outbox.legacyReviewEventIds.mockResolvedValue([]);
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
		db.itsmConnection.count.mockResolvedValue(1);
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
		expect(ticket.scheduleDelivery).toHaveBeenCalledWith(db, queued);
	});

	it("queues an unknown event again when the receiver does not have it", async () => {
		db.itsmEvent.findFirst
			.mockResolvedValueOnce({ id: "evt_1", teamId: "team_a" })
			.mockResolvedValueOnce({ ...head, status: "unknown" });

		await expect(reconcileDelivery(session as never, "evt_1", false)).resolves.toEqual({ id: "evt_1", status: "pending" });
		expect(ticket.scheduleDelivery).toHaveBeenCalledWith(db, expect.objectContaining({ id: "evt_1", status: "pending" }));
	});

	it("keeps the receipt unresolved if the destination no longer accepts outbound events", async () => {
		db.itsmConnection.count.mockResolvedValue(0);
		db.itsmEvent.findFirst.mockResolvedValue({ ...head, status: "error" });
		await expect(reconcileDelivery(session as never, head.id, false)).rejects.toBeInstanceOf(ConflictError);
		expect(db.itsmEvent.update).not.toHaveBeenCalled();
		expect(ticket.scheduleDelivery).not.toHaveBeenCalled();
	});

	it("reuses a retry already in the queue", async () => {
		outbox.eventsWithQueuedDelivery.mockResolvedValue(new Set([head.id]));
		db.itsmEvent.findFirst.mockResolvedValue({ ...head, status: "error" });
		await expect(reconcileDelivery(session as never, head.id, false)).resolves.toMatchObject({ status: "pending" });
		expect(ticket.scheduleDelivery).not.toHaveBeenCalled();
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
			orderBy: [{ createdAt: "asc" }, { id: "asc" }],
		}));
	});

	it("filters non-reviewable legacy receipts before fetching the first page", async () => {
		db.itsmEvent.findMany.mockResolvedValueOnce([]);
		outbox.legacyReviewEventIds.mockResolvedValueOnce(["adopted"]);
		await listItsmEvents({ needsAttention: true, session: { ...session, roles: ["admin"], currentTeamId: null } });
		expect(db.itsmEvent.findMany).toHaveBeenCalledWith(expect.objectContaining({
			where: expect.objectContaining({ AND: [{ OR: [{ ownerBound: true }, { id: { in: ["adopted"] } }] }] }),
		}));
	});

	it("continues past a full page of retries and limits the actionable results", async () => {
		const retries = Array.from({ length: 200 }, (_, i) => ({ ...head, id: `retry-${i}`, status: "error" }));
		db.itsmEvent.findMany.mockResolvedValueOnce(retries).mockResolvedValueOnce([
			{ ...head, id: "stalled", status: "unknown" },
			{ ...head, id: "later", status: "error" },
		]);
		outbox.eventsWithQueuedDelivery.mockResolvedValueOnce(new Set(retries.map((row) => row.id)));

		const events = await listItsmEvents({ needsAttention: true, limit: 1, session });

		expect(events.map((event) => event.id)).toEqual(["stalled"]);
		expect(db.itsmEvent.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
			where: expect.objectContaining({ teamId: "team_a", ownerBound: true }),
			cursor: { id: "retry-199" }, skip: 1,
		}));
	});

	it("stops at an empty page after filtering a full batch of automatic retries", async () => {
		const retries = Array.from({ length: 200 }, (_, i) => ({ ...head, id: String(i), status: "error" }));
		db.itsmEvent.findMany.mockResolvedValueOnce(retries).mockResolvedValueOnce([]);
		outbox.eventsWithQueuedDelivery.mockResolvedValueOnce(new Set(retries.map(row => row.id)));
		await expect(listItsmEvents({ needsAttention: true, session })).resolves.toEqual([]);
		expect(db.itsmEvent.findMany).toHaveBeenCalledTimes(2);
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
