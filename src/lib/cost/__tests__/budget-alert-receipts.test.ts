// @vitest-environment node
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

const DATABASE = process.env.RUN_DATABASE_INTEGRATION_TESTS === "1";

const mocks = vi.hoisted(() => ({
	warn: vi.fn(),
	backlog: vi.fn(),
	prisma: {
		itsmConnection: { findMany: vi.fn(async () => []) },
		$queryRaw: vi.fn(),
	},
}));
// The database is real when the integration run asks for it, a stand-in otherwise.
vi.mock("@/lib/db", async (load) => process.env.RUN_DATABASE_INTEGRATION_TESTS === "1" ? load() : { prisma: mocks.prisma });
vi.mock("@/lib/logging", async (load) => {
	const actual = await load<typeof import("@/lib/logging")>();
	return {
		...actual,
		createLogger: (scope: string) => ({
			...actual.createLogger(scope),
			warn: (message: string, ...rest: unknown[]) => { mocks.warn(scope, message, ...rest); },
		}),
	};
});

const repoFile = (relative: string) => readFileSync(path.resolve(__dirname, "../../../..", relative), "utf8");

beforeEach(() => {
	mocks.warn.mockClear();
});

describe("FR2-P2-2: which inbox notices the backfill migration adopts as budget alert receipts", () => {
	it("takes only notices sent after the budget was last written, for both stages", () => {
		const migration = repoFile(BACKFILL_MIGRATION);
		// One per stage: the warning and the over-limit notice.
		expect(migration.match(/AND n\."createdAt" > b\."updatedAt"/g)).toHaveLength(2);
		expect(migration.match(/ON CONFLICT DO NOTHING;/g)).toHaveLength(2);
	});
});

const BACKFILL_MIGRATION = "prisma/migrations/20261213020000_backfill_cost_budget_alert_deliveries/migration.sql";

/** The backfill migration's statements, as `prisma migrate deploy` runs them. */
function backfillStatements() {
	return repoFile(BACKFILL_MIGRATION).split(/;\s*\n/)
		.map((statement) => statement.split("\n").filter((line) => !line.startsWith("--")).join("\n").trim())
		.filter(Boolean);
}

describe.skipIf(!DATABASE)("FR2-P2-2 on PostgreSQL: an edited budget alerts again", () => {
	const teamId = `fc2-budget-${randomUUID()}`;
	const session = { userId: teamId, roles: ["operator" as const], currentTeamId: teamId };
	const managers = [`${teamId}-a`, `${teamId}-b`];
	// The period that is running: an edit clears the receipts of the current period, on the real clock.
	const now = new Date();
	let effectiveDate: Date;
	let periodStart: string;
	let prisma: typeof import("@/lib/db").prisma;
	let budgets: typeof import("@/lib/cost/service-budgets");
	let deliveries: typeof import("@/lib/cost/budget-deliveries");
	let announce: MockInstance<typeof import("@/lib/notification/service").announceStoredNotifications>;

	beforeAll(async () => {
		assertDisposableTestDatabase();
		({ prisma } = await import("@/lib/db"));
		budgets = await import("@/lib/cost/service-budgets");
		effectiveDate = budgets.getBudgetPeriodRange("monthly", now).start;
		periodStart = effectiveDate.toISOString().slice(0, 10);
		deliveries = await import("@/lib/cost/budget-deliveries");
		const notifications = await import("@/lib/notification/service");
		announce = vi.spyOn(notifications, "announceStoredNotifications").mockResolvedValue(undefined);
		await prisma.team.create({ data: { id: teamId, slug: teamId, name: teamId } });
		await prisma.identityTemplate.create({ data: { id: teamId, name: teamId, permissions: ["cost:manage"] } });
		await prisma.user.createMany({ data: managers.map((id) => ({ id, username: id, passwordHash: "fixture", status: "ACTIVE" })) });
		await prisma.teamMember.createMany({ data: managers.map((userId) => ({ teamId, userId, identityTemplateId: teamId })) });
	});

	afterAll(async () => {
		announce?.mockRestore();
		await prisma.notification.deleteMany({ where: { userId: { in: managers } } });
		await prisma.costEntry.deleteMany({ where: { teamId } });
		await prisma.costBudget.deleteMany({ where: { teamId } });
		await prisma.user.deleteMany({ where: { id: { in: managers } } });
		await prisma.identityTemplate.deleteMany({ where: { id: teamId } });
		await prisma.team.delete({ where: { id: teamId } });
		await prisma.$disconnect();
	});

	it("re-alerts after a limit or threshold edit, with the old notices still in the inbox", async () => {
		const budget = await prisma.costBudget.create({ data: { teamId, name: "Compute", category: "vps", currency: "EUR", limitAmount: "100" } });
		await prisma.costEntry.create({ data: { teamId, category: "vps", currency: "EUR", provider: "fixture", amount: "85", effectiveDate } });
		const fixture = new Set(managers);
		/** Who of the two managers the next check told, and with which notice. */
		const check = async () => {
			announce.mockClear();
			const result = await budgets.checkBudgetAlerts(now, session);
			const told = announce.mock.calls.flatMap(([page]) => [...page] as Array<{ userId: string; messageCode?: string | null; actionUrl?: string | null }>)
				.filter((row) => fixture.has(row.userId) && row.actionUrl?.includes(budget.id))
				.map((row) => `${row.userId.slice(-1)}:${row.messageCode}`).sort();
			return { told, status: result.budgets.find((row) => row.id === budget.id)?.usageStatus };
		};
		const receipts = async () => Number((await prisma.$queryRaw<{ count: bigint }[]>`
			SELECT count(*) AS count FROM cost_budget_alert_deliveries WHERE budget_id = ${budget.id} AND user_id IN (${managers[0]}, ${managers[1]})`)[0]!.count);
		const inbox = () => prisma.notification.count({ where: { userId: { in: managers }, actionUrl: { startsWith: `/cost-summary?budget=${budget.id}` } } });

		// 85 of 100 at an 80% threshold: both managers are warned, once.
		expect(await check()).toEqual({ told: ["a:costBudgetAlert", "b:costBudgetAlert"], status: "threshold" });
		expect(await check()).toMatchObject({ told: [] });
		expect(await receipts()).toBe(2);
		expect(await inbox()).toBe(2);

		// The limit is edited. The edit clears the period's receipts, and the two notices of the old limit are
		// still in the inbox under the same link: they used to be adopted as deliveries in the next check, which
		// put the receipts back and kept the budget silent for the rest of the period.
		await budgets.updateCostBudget(budget.id, { limitAmount: "95.00" }, session);
		expect(await receipts()).toBe(0);
		expect(await check()).toEqual({ told: ["a:costBudgetAlert", "b:costBudgetAlert"], status: "threshold" });
		expect(await inbox()).toBe(4);
		expect(await check()).toMatchObject({ told: [] });

		// A rename changes nothing the budget alerts on: the receipts stand, nobody is told again.
		await budgets.updateCostBudget(budget.id, { name: "Compute (renamed)" }, session);
		expect(await receipts()).toBe(2);
		expect(await check()).toMatchObject({ told: [] });

		// The backfill migration may run after an edit (an upgrade from a release before the ledger). After a
		// threshold edit it must not rebuild the receipts from the notices of the old threshold.
		await budgets.updateCostBudget(budget.id, { alertThresholdPercent: 70 }, session);
		for (const statement of backfillStatements()) await prisma.$executeRawUnsafe(statement);
		expect(await receipts()).toBe(0);
		expect(await check()).toEqual({ told: ["a:costBudgetAlert", "b:costBudgetAlert"], status: "threshold" });
		expect(await inbox()).toBe(6);

		// A release before the ledger told one manager after the last edit, and kept only that notice. The
		// upgrade's backfill migration turns it into a receipt, so its reader is not told twice.
		const edited = await budgets.updateCostBudget(budget.id, { alertThresholdPercent: 60 }, session);
		await prisma.notification.create({ data: {
			teamId, userId: managers[0]!, type: "system", title: "legacy", message: "legacy",
			actionUrl: deliveries.budgetAlertActionUrl(budget.id, periodStart, "threshold"),
			createdAt: new Date(new Date(edited.updatedAt).getTime() + 1000),
		} });
		for (const statement of backfillStatements()) await prisma.$executeRawUnsafe(statement);
		expect(await receipts()).toBe(1);
		expect(await check()).toEqual({ told: ["b:costBudgetAlert"], status: "threshold" });
		expect(await receipts()).toBe(2);

		// Lowered below what is already spent: the over-limit notice goes out, and only once.
		await budgets.updateCostBudget(budget.id, { limitAmount: "80.00" }, session);
		expect(await check()).toEqual({ told: ["a:costBudgetExhausted", "b:costBudgetExhausted"], status: "exhausted" });
		expect(await check()).toMatchObject({ told: [] });
	}, 60_000);

	it("keeps the receipts of an edited budget when the database role may only read and add them", async () => {
		const budget = await prisma.costBudget.create({ data: { teamId, name: "Storage", category: "storage", currency: "EUR", limitAmount: "100" } });
		await prisma.$transaction((tx) => deliveries.claimBudgetDeliveries(tx, budget.id, periodStart, managers));
		const receipts = async () => Number((await prisma.$queryRaw<{ count: bigint }[]>`
			SELECT count(*) AS count FROM cost_budget_alert_deliveries WHERE budget_id = ${budget.id}`)[0]!.count);
		// The runtime role deploy/README.md asks for: SELECT and INSERT on the ledger, nothing more.
		const role = `w4leftover_receipts_${randomUUID().replaceAll("-", "")}`;
		const { schema } = (await prisma.$queryRaw<{ schema: string }[]>`SELECT current_schema() AS schema`)[0]!;
		await prisma.$executeRawUnsafe(`CREATE ROLE ${role} NOLOGIN`);
		try {
			await prisma.$executeRawUnsafe(`GRANT USAGE ON SCHEMA "${schema}" TO ${role}`);
			await prisma.$executeRawUnsafe(`GRANT SELECT, INSERT ON cost_budget_alert_deliveries TO ${role}`);
			const reset = await prisma.$transaction(async (tx) => {
				await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
				return deliveries.resetBudgetDeliveries(tx, budget.id, periodStart);
			});
			expect(reset).toBe(false);
			expect(await receipts()).toBe(2);
			expect(mocks.warn).toHaveBeenCalledWith("cost:budget-deliveries", expect.stringContaining("may not delete"), expect.anything());
			// A role that may delete them forgets the period's receipts.
			expect(await prisma.$transaction((tx) => deliveries.resetBudgetDeliveries(tx, budget.id, periodStart))).toBe(true);
			expect(await receipts()).toBe(0);
		} finally {
			await prisma.$executeRawUnsafe(`DROP OWNED BY ${role}`);
			await prisma.$executeRawUnsafe(`DROP ROLE ${role}`);
		}
	});
});
