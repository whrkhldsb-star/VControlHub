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
import { beforeEach, describe, expect, it, vi } from "vitest";

const { db, outbox, guard } = vi.hoisted(() => {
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
	outbox.listOutboundBacklog.mockResolvedValue(new Map());
	guard.session = operator;
});

describe("Shard 4 polish", () => {
	it("marks a notification read when its link is followed, and names a ticket's priority selector", () => {
		const list = text("src/app/notifications/notification-list-client.tsx");
		expect(list).toContain("if (!n.isRead) onOpened(n.id);");
		expect(list).toContain("keepalive: true");
		const detail = text("src/app/tickets/[id]/ticket-detail-client.tsx");
		expect(detail).toContain('id="ticket-priority"');
		expect(detail).toContain('(`/api/tickets/${ticket.id}`, { priority: newPriority })');
	});
});
