-- R20: Layered approval policy overrides (FK-less), admin-only server policyTags,
-- snippet OS dialects, scheduled task OS pin, rolling canary batch execution
-- fields, and AI multi-target execute_command support.

CREATE TYPE "SnippetOsDialect" AS ENUM ('ANY', 'LINUX', 'WINDOWS');

CREATE TYPE "CommandHaltReason" AS ENUM (
  'CANARY_FAILED',
  'TARGET_FAILED',
  'OUTCOME_UNKNOWN',
  'EXECUTOR_LOST',
  'AUTHORIZATION_REVOKED'
);

-- Deliberately without IF NOT EXISTS so the upgrade preflight verifies the
-- unique scopeKey index belongs to a brand-new table, and FK-less on teamId.
CREATE TABLE "approval_policy_overrides" (
  "id" TEXT NOT NULL,
  "scopeKey" TEXT NOT NULL,
  "teamId" TEXT,
  "serverTag" TEXT,
  "commandApprovalPolicy" TEXT,
  "aiCommandApprovalPolicy" TEXT,
  "deployApprovalPolicy" TEXT,
  "aiMaxAutomationMode" TEXT,
  "aiFullAutoAllowCritical" BOOLEAN,
  "description" TEXT,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdById" TEXT NOT NULL,
  "updatedById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "approval_policy_overrides_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "approval_policy_overrides_scopeKey_key" ON "approval_policy_overrides"("scopeKey");
CREATE INDEX "approval_policy_overrides_teamId_idx" ON "approval_policy_overrides"("teamId");
CREATE INDEX "approval_policy_overrides_serverTag_idx" ON "approval_policy_overrides"("serverTag");

ALTER TABLE "servers" ADD COLUMN IF NOT EXISTS "policyTags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

ALTER TABLE "snippets" ADD COLUMN IF NOT EXISTS "osDialect" "SnippetOsDialect" NOT NULL DEFAULT 'ANY';
CREATE INDEX IF NOT EXISTS "snippets_osDialect_updatedAt_idx" ON "snippets"("osDialect", "updatedAt");

ALTER TABLE "scheduled_tasks" ADD COLUMN IF NOT EXISTS "expectedOperatingSystem" TEXT;

ALTER TABLE "command_requests" ADD COLUMN IF NOT EXISTS "policyEvidence" JSONB;
ALTER TABLE "command_requests" ADD COLUMN IF NOT EXISTS "canaryFirst" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "command_requests" ADD COLUMN IF NOT EXISTS "maxConcurrency" INTEGER NOT NULL DEFAULT 5;
ALTER TABLE "command_requests" ADD COLUMN IF NOT EXISTS "stopOnFailure" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "command_requests" ADD COLUMN IF NOT EXISTS "executionEpoch" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "command_requests" ADD COLUMN IF NOT EXISTS "haltReason" "CommandHaltReason";
ALTER TABLE "command_requests" ADD COLUMN IF NOT EXISTS "haltedAt" TIMESTAMP(3);

ALTER TABLE "command_targets" ADD COLUMN IF NOT EXISTS "dispatchOrder" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "command_targets" ADD COLUMN IF NOT EXISTS "skipReason" "CommandHaltReason";
ALTER TABLE "command_targets" ADD COLUMN IF NOT EXISTS "sshDispatchedAt" TIMESTAMP(3);

ALTER TABLE "ai_hosted_actions" ADD COLUMN IF NOT EXISTS "targetServerIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
