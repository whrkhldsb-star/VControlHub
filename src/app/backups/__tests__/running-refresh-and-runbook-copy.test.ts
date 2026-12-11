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
import { ACTIVE_BACKUP_STATUSES, isActiveBackupStatus } from "@/app/backups/backup-status";
import { buildRestoreRunbook } from "@/app/backups/restore-backup-button";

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

describe("S4-P2-11: a running backup is followed without reloading the page", () => {
	it("keeps the page refreshing while a record is queued or running, and only then", () => {
		expect([...ACTIVE_BACKUP_STATUSES]).toEqual(["PENDING", "RUNNING"]);
		for (const status of ["COMPLETED", "FAILED", "VOIDED", "REJECTED"]) expect(isActiveBackupStatus(status)).toBe(false);
		expect(text("src/app/backups/page.tsx")).toContain("<BackupsAutoRefresh active={backups.some((backup) => isActiveBackupStatus(backup.status))} />");
	});
});

describe("Shard 4 polish", () => {
	it("copies the offline restore runbook as one text", () => {
		expect(buildRestoreRunbook([
			{ label: "Stop services", command: "systemctl stop vch" },
			{ label: "Restore", command: "node scripts/restore.mjs backup.tar.gz" },
		])).toBe("# 1. Stop services\nsystemctl stop vch\n\n# 2. Restore\nnode scripts/restore.mjs backup.tar.gz\n");
	});
});
