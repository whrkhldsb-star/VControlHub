import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { isAutomaticMigration, largeIndexWarnings } from "../../deploy/check-upgrade-migrations.mjs";

describe("Prisma migrations", () => {
  it("accepts unbound legacy conversations and scan logs during automatic upgrades", async () => {
    const sql = await readFile(
      path.resolve(__dirname, "../migrations/20261121090000_ai_conversation_team_ops_job/migration.sql"), "utf8",
    );
    expect(isAutomaticMigration(sql)).toBe(true);
    expect(sql).toContain('ALTER TABLE "ai_conversations" ADD COLUMN "teamId" TEXT;');
    expect(sql).toContain('ALTER TABLE "ai_ops_logs" ADD COLUMN "jobId" TEXT;');
  });

  it("uses the mapped alert_rules table name when adding alert duration tracking", async () => {
    const migration = await readFile(
      path.resolve(__dirname, "../migrations/20260525015200_add_alert_rule_last_matched_at/migration.sql"),
      "utf8",
    );

    expect(migration).toContain('ALTER TABLE "alert_rules" ADD COLUMN "lastMatchedAt" TIMESTAMP(3);');
    expect(migration).not.toContain('ALTER TABLE "AlertRule"');
  });

  it("auto-approves the R15 revoked_session_ids table and composite indexes migration", async () => {
    const sql = await readFile(
      path.resolve(__dirname, "../migrations/20261127030000_r15_revoked_sessions_and_indexes/migration.sql"),
      "utf8",
    );
    expect(isAutomaticMigration(sql)).toBe(true);
    expect(sql).toContain('CREATE TABLE "revoked_session_ids"');
    expect(sql).not.toContain("REFERENCES");
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS "audit_logs_teamId_createdAt_idx"');
    const warnings = largeIndexWarnings(sql, "20261127030000_r15_revoked_sessions_and_indexes");
    expect(warnings.map((w) => w.table)).toEqual(["audit_logs", "notifications"]);
  });

  it("auto-approves the R19 AI modes and command policy migration", async () => {
    const sql = await readFile(
      path.resolve(__dirname, "../migrations/20261127220000_r19_ai_modes_command_policy/migration.sql"),
      "utf8",
    );
    expect(isAutomaticMigration(sql)).toBe(true);
    expect(sql).toContain('CREATE TYPE "CommandOrigin"');
    expect(sql).toContain('ALTER TYPE "AiAutomationMode" ADD VALUE IF NOT EXISTS');
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS "ai_hosted_actions_commandRequestId_idx"');
    expect(sql).not.toContain("CREATE UNIQUE INDEX");
    expect(sql).not.toContain("REFERENCES");
  });

  it("auto-approves the R20 policy overrides, Windows dialect, canary, and AI multi-target migration", async () => {
    const sql = await readFile(
      path.resolve(__dirname, "../migrations/20261128070000_r20_policy_windows_canary_diff_audit/migration.sql"),
      "utf8",
    );
    expect(isAutomaticMigration(sql)).toBe(true);
    expect(largeIndexWarnings(sql, "20261128070000_r20_policy_windows_canary_diff_audit")).toEqual([]);
    expect(sql).toContain('CREATE TYPE "SnippetOsDialect"');
    expect(sql).toContain('CREATE TYPE "CommandHaltReason"');
    expect(sql).toContain('CREATE TABLE "approval_policy_overrides" (');
    expect(sql).not.toContain('CREATE TABLE IF NOT EXISTS "approval_policy_overrides"');
    expect(sql).toContain('CREATE UNIQUE INDEX "approval_policy_overrides_scopeKey_key"');
    expect(sql).not.toContain("REFERENCES");
    expect(sql).not.toMatch(/\bUPDATE\b/i);
  });
});
