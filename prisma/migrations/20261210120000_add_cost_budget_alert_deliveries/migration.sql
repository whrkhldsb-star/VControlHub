-- Budget alert delivery receipts (src/lib/cost/budget-deliveries.ts), previously created on first use by
-- ensureBudgetDeliveryTable(). Same columns, primary key and index as that runtime DDL, so a database that
-- already has the table keeps it, and its rows, unchanged: both statements are IF NOT EXISTS.
--
-- Deliberately FK-less (see approval_policy_overrides): REFERENCES to cost_budgets or "User" would stop the
-- upgrade preflight from approving this migration automatically. A table created at runtime keeps the ON
-- DELETE CASCADE keys it was created with; on a fresh database a receipt of a deleted budget or user is
-- inert, since budget ids are never reused.
CREATE TABLE IF NOT EXISTS "cost_budget_alert_deliveries" (
    "budget_id" TEXT NOT NULL,
    "period_start" DATE NOT NULL,
    "user_id" TEXT NOT NULL,

    CONSTRAINT "cost_budget_alert_deliveries_pkey" PRIMARY KEY ("budget_id", "period_start", "user_id")
);

CREATE INDEX IF NOT EXISTS "cost_budget_alert_deliveries_user_idx" ON "cost_budget_alert_deliveries"("user_id");
