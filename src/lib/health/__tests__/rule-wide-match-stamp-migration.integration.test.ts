// @vitest-environment node
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";

import { ALERT_RULE_SELECT, evaluateAlertRule, type AlertRuleContext, type EvaluatedAlertRule } from "../alert-rule-evaluation";

const CLEARED = "20261221030100_alert_rule_stamps_without_per_server_state";
const DROPPED = "20261222020100_alert_rules_drop_rule_wide_match_stamp";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("alert rules stamped before per-server match state (PostgreSQL)", () => {
  const teamId = `w5b-alert-${randomUUID()}`;
  const serverId = `${teamId}-server`;
  const rule = { metric: "cpu_usage", operator: "gte", threshold: 80, durationSeconds: 60, teamId, notifyChannels: ["in_app"] };
  // The rule-wide stamp as the releases before its removal stored it.
  const restoreStampColumn = () => prisma.$executeRawUnsafe(`ALTER TABLE "alert_rules" ADD COLUMN IF NOT EXISTS "lastMatchedAt" TIMESTAMP(3)`);
  const stampColumns = async () => (await prisma.$queryRaw<{ count: number }[]>`SELECT count(*)::int AS count
    FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'alert_rules' AND column_name = 'lastMatchedAt'`)[0]!.count;

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id: teamId, name: teamId, slug: teamId } });
    await prisma.server.create({ data: { id: serverId, teamId, name: serverId, host: "localhost", port: 1, username: "test", tags: [] } });
  });
  afterAll(async () => {
    // A run that failed half-way leaves the column behind.
    await prisma.$executeRawUnsafe(`ALTER TABLE "alert_rules" DROP COLUMN IF EXISTS "lastMatchedAt"`);
    await prisma.alertIncident.deleteMany({ where: { serverId } });
    await prisma.alertRule.deleteMany({ where: { teamId } });
    await prisma.server.deleteMany({ where: { id: serverId } });
    await prisma.team.deleteMany({ where: { id: teamId } });
    await prisma.$disconnect();
  });

  it("drops the rule-wide stamp, and the rule then waits out its duration for a server over the threshold", async () => {
    const stampedAt = new Date("2026-06-01T00:00:00.000Z");
    await restoreStampColumn();
    const before = await prisma.alertRule.create({ data: { ...rule, name: `${teamId} before`, matchState: Prisma.DbNull } });
    const current = await prisma.alertRule.create({ data: {
      ...rule, name: `${teamId} current`, matchState: { [serverId]: stampedAt.toISOString() },
    } });
    await prisma.$executeRaw`UPDATE alert_rules SET "lastMatchedAt" = ${stampedAt} WHERE "teamId" = ${teamId}`;

    await applyMigrationSql(CLEARED, { alert_rules: `"teamId" = '${teamId}'` });
    await applyMigrationSql(DROPPED);

    expect(await stampColumns()).toBe(0);
    const read = (id: string) => prisma.alertRule.findUniqueOrThrow({ where: { id } });
    expect(await read(before.id)).toMatchObject({ matchState: null });
    expect(await read(current.id)).toMatchObject({ matchState: { [serverId]: stampedAt.toISOString() } });

    const evaluated = { ...await prisma.alertRule.findUniqueOrThrow({ where: { id: before.id }, select: ALERT_RULE_SELECT }),
      version: "w5b", notifyChannels: [] } as unknown as EvaluatedAlertRule;
    const context: AlertRuleContext = {
      servers: [{ serverId, serverName: serverId, enabled: true, status: "online", cpu: 95, lastCheck: new Date().toISOString() }] as never,
      openFingerprints: new Set(),
      serverIdsForTeam: async () => new Set([serverId]),
    };
    await evaluateAlertRule(evaluated, context);
    expect(await prisma.alertIncident.count({ where: { ruleId: before.id } })).toBe(0);
    const after = await read(before.id);
    expect(Object.keys(after.matchState as object)).toEqual([serverId]);
    expect(Date.parse((after.matchState as Record<string, string>)[serverId]!)).toBeGreaterThan(stampedAt.getTime());
  });
});
