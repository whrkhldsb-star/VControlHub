// @vitest-environment node
/**
 * OP2 low-priority polish, shards 3 (files, shares, media, storage, image bed) and 4 (alerts, tickets,
 * notifications, backups, cost, status, E2E). One block per item, named by its id; the services run against a
 * mocked database, so what is asserted is the rule. The suites next to each module hold the longer scenarios.
 */
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { db } = vi.hoisted(() => {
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
const { isAutomaticMigration } = await import("../../../../deploy/check-upgrade-migrations.mjs");

const ROOT = path.resolve(__dirname, "../../../..");
const text = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8");

beforeEach(() => {
	vi.clearAllMocks();
	db.$transaction.mockImplementation(async (arg: unknown) => (typeof arg === "function" ? (arg as (tx: typeof db) => unknown)(db) : Promise.all(arg as unknown[])));
});

describe("S4-11: the budget alert ledger is a migrated model", () => {
	it("creates it with the runtime DDL's columns, key and index, idempotently and auto-approvably", async () => {
		const sql = await readFile(path.join(ROOT, "prisma/migrations/20261210120000_add_cost_budget_alert_deliveries/migration.sql"), "utf8");
		expect(isAutomaticMigration(sql)).toBe(true);
		expect(sql).toContain('CREATE TABLE IF NOT EXISTS "cost_budget_alert_deliveries"');
		expect(sql).toContain('CONSTRAINT "cost_budget_alert_deliveries_pkey" PRIMARY KEY ("budget_id", "period_start", "user_id")');
		expect(sql).toContain('CREATE INDEX IF NOT EXISTS "cost_budget_alert_deliveries_user_idx" ON "cost_budget_alert_deliveries"("user_id");');
		const schema = text("prisma/schema.prisma");
		expect(schema).toMatch(/model CostBudgetAlertDelivery \{[\s\S]*?periodStart DateTime @map\("period_start"\) @db\.Date[\s\S]*?@@map\("cost_budget_alert_deliveries"\)/);
		// The fallback creates the very same table where the migrations have not run.
		expect(text("src/lib/cost/budget-deliveries.ts")).toContain('CONSTRAINT "cost_budget_alert_deliveries_pkey" PRIMARY KEY ("budget_id", "period_start", "user_id")');
	});
});
