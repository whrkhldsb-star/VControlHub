import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";

const logger = createLogger("cost:budget-deliveries");

/**
 * A budget alerts twice in a period: when usage passes the warning threshold, and again when it reaches the
 * limit. One receipt per budget, period and user used to cover both, so whoever had been warned at 80% heard
 * nothing when the budget ran out.
 *
 * The ledger's key is (budget, period_start, user) and the runtime role may hold only SELECT and INSERT on
 * it (deploy/README.md), so the stage cannot become a column here without a migration role. A budget period
 * always starts on the first of a month: the receipt of the "exhausted" stage is filed under the second.
 */
export type BudgetAlertStage = "threshold" | "exhausted";

/** The `period_start` a stage's receipts are filed under (see {@link BudgetAlertStage}). */
export function budgetDeliveryPeriodKey(periodStart: string, stage: BudgetAlertStage): string {
	return stage === "exhausted" ? `${periodStart.slice(0, 8)}02` : periodStart;
}

/** Where a stage's notice links to; also what tells the stages apart when receipts are rebuilt from the inbox. */
export function budgetAlertActionUrl(budgetId: string, periodStart: string, stage: BudgetAlertStage): string {
	const base = `/cost-summary?budget=${budgetId}&periodStart=${periodStart}`;
	return stage === "exhausted" ? `${base}&stage=exhausted` : base;
}

// The ledger is a Prisma model (CostBudgetAlertDelivery) created by the migration
// 20261210120000_add_cost_budget_alert_deliveries. The receipts earlier releases kept only as inbox
// notices became ledger rows once, in 20261213020000_backfill_cost_budget_alert_deliveries: only
// notices sent after the budget was last written, since an edit of what the budget alerts on clears
// the period's receipts and the notices of the old condition must not restore them. Since then the
// ledger alone records a delivery; an inbox notice never stands in for a receipt.
// Creating the table here is only the fallback for a database the migrations have not reached,
// with the migration's exact DDL (FK-less, see the model), so every database ends up with one
// shape. Ordinary checks need only DML.
export async function ensureBudgetDeliveryTable() {
	const [table] = await prisma.$queryRaw<{ present: boolean }[]>`
		SELECT to_regclass('cost_budget_alert_deliveries') IS NOT NULL AS present
	`;
	if (table?.present) return;
	await prisma.$transaction(async tx => {
		await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('cost_budget_alert_deliveries'))`;
		await tx.$executeRaw`
			CREATE TABLE IF NOT EXISTS "cost_budget_alert_deliveries" (
				"budget_id" TEXT NOT NULL,
				"period_start" DATE NOT NULL,
				"user_id" TEXT NOT NULL,
				CONSTRAINT "cost_budget_alert_deliveries_pkey" PRIMARY KEY ("budget_id", "period_start", "user_id")
			)`;
		await tx.$executeRaw`CREATE INDEX IF NOT EXISTS "cost_budget_alert_deliveries_user_idx" ON "cost_budget_alert_deliveries"("user_id")`;
	});
}

export async function claimBudgetDeliveries(tx: Prisma.TransactionClient, budgetId: string, periodStart: string, userIds: string[], stage: BudgetAlertStage = "threshold") {
	const claimed = await tx.$queryRaw<{ user_id: string }[]>`
		INSERT INTO cost_budget_alert_deliveries (budget_id, period_start, user_id)
		SELECT ${budgetId}, ${budgetDeliveryPeriodKey(periodStart, stage)}::date, id FROM "User" WHERE id IN (${Prisma.join(userIds)})
		ON CONFLICT DO NOTHING RETURNING user_id
	`;
	return claimed.map(row => row.user_id);
}

/**
 * Forget what was delivered for the period that starts on `periodStart`, both stages. Called with the edit
 * that changes what the budget alerts on (its limit, threshold, period, currency or category): the receipts
 * answered "has this user been told that *that* budget was passed", and kept, a budget lowered below the
 * current usage, or raised and passed again, stayed silent until the next period.
 *
 * Only where the ledger exists and this role may delete from it. A role limited to SELECT and INSERT keeps
 * the receipts (and the edit still succeeds): the statement is not attempted, since a refused one would
 * abort the caller's transaction.
 */
export async function resetBudgetDeliveries(tx: Prisma.TransactionClient, budgetId: string, periodStart: string): Promise<boolean> {
	const [ledger] = await tx.$queryRaw<{ present: boolean; deletable: boolean }[]>`
		SELECT to_regclass('cost_budget_alert_deliveries') IS NOT NULL AS present,
			COALESCE(has_table_privilege(to_regclass('cost_budget_alert_deliveries'), 'DELETE'), false) AS deletable
	`;
	if (!ledger?.present) return false;
	if (!ledger.deletable) {
		logger.warn("budget alert receipts kept: this database role may not delete from cost_budget_alert_deliveries", { budgetId, periodStart });
		return false;
	}
	await tx.$executeRaw`
		DELETE FROM cost_budget_alert_deliveries
		WHERE budget_id = ${budgetId} AND period_start >= ${periodStart}::date
	`;
	return true;
}
