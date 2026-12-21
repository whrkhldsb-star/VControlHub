// @vitest-environment node
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";

import { ALERT_RULE_SELECT, evaluateAlertRule, type AlertRuleContext, type EvaluatedAlertRule } from "../alert-rule-evaluation";

const MIGRATION = "20261221030100_alert_rule_stamps_without_per_server_state";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("alert rules stamped before per-server match state (PostgreSQL)", () => {
  const teamId = `w3compat2-alert-${randomUUID()}`;
  const serverId = `${teamId}-server`;
  const rule = { metric: "cpu_usage", operator: "gte", threshold: 80, durationSeconds: 60, teamId, notifyChannels: ["in_app"] };

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id: teamId, name: teamId, slug: teamId } });
    await prisma.server.create({ data: { id: serverId, teamId, name: serverId, host: "localhost", port: 1, username: "test", tags: [] } });
  });
  afterAll(async () => {
    await prisma.alertIncident.deleteMany({ where: { serverId } });
    await prisma.alertRule.deleteMany({ where: { teamId } });
    await prisma.server.deleteMany({ where: { id: serverId } });
    await prisma.team.deleteMany({ where: { id: teamId } });
    await prisma.$disconnect();
  });

  it("clears the rule-wide stamp, and the rule then waits out its duration for a server over the threshold", async () => {
    const stampedAt = new Date("2026-06-01T00:00:00.000Z");
    const before = await prisma.alertRule.create({ data: {
      ...rule, name: `${teamId} before`, matchState: Prisma.DbNull, lastMatchedAt: stampedAt,
    } });
    const current = await prisma.alertRule.create({ data: {
      ...rule, name: `${teamId} current`, matchState: { [serverId]: stampedAt.toISOString() }, lastMatchedAt: stampedAt,
    } });
    await applyMigrationSql(MIGRATION, { alert_rules: `"teamId" = '${teamId}'` });
    const read = (id: string) => prisma.alertRule.findUniqueOrThrow({ where: { id } });
    expect(await read(before.id)).toMatchObject({ lastMatchedAt: null, matchState: null });
    expect(await read(current.id)).toMatchObject({ lastMatchedAt: stampedAt, matchState: { [serverId]: stampedAt.toISOString() } });

    const evaluated = { ...await prisma.alertRule.findUniqueOrThrow({ where: { id: before.id }, select: ALERT_RULE_SELECT }),
      version: "w3compat2", notifyChannels: [] } as unknown as EvaluatedAlertRule;
    const context: AlertRuleContext = {
      servers: [{ serverId, serverName: serverId, enabled: true, status: "online", cpu: 95, lastCheck: new Date().toISOString() }] as never,
      openFingerprints: new Set(),
      serverIdsForTeam: async () => new Set([serverId]),
    };
    await evaluateAlertRule(evaluated, context);
    expect(await prisma.alertIncident.count({ where: { ruleId: before.id } })).toBe(0);
    const after = await read(before.id);
    expect(Object.keys(after.matchState as object)).toEqual([serverId]);
    expect(after.lastMatchedAt!.getTime()).toBeGreaterThan(stampedAt.getTime());

    await applyMigrationSql(MIGRATION, { alert_rules: `"teamId" = '${teamId}'` });
    expect(await read(before.id)).toMatchObject({ lastMatchedAt: after.lastMatchedAt });
  });
});
