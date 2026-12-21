// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";
import { updateAlertRule } from "../service";

const MIGRATION = "20261222020200_alert_rule_lists_never_null";

/**
 * The first releases created an alert rule's server and channel lists as nullable columns, and the hub read NULL as
 * the empty list. The migration stores that empty list, so such a rule can be edited like any other, and the columns
 * refuse NULL from then on.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("alert rules stored with NULL lists (PostgreSQL)", () => {
  const id = `w5b-lists-${randomUUID()}`;
  const session = { userId: id, roles: ["admin" as const], currentTeamId: id };
  // The columns as the releases before this migration left them.
  const allowNullLists = () => prisma.$executeRawUnsafe(`ALTER TABLE "alert_rules"
    ALTER COLUMN "serverIds" DROP NOT NULL, ALTER COLUMN "serverIds" DROP DEFAULT,
    ALTER COLUMN "notifyChannels" DROP NOT NULL, ALTER COLUMN "notifyChannels" DROP DEFAULT`);
  const lists = async (ruleId: string) => (await prisma.$queryRaw<{ serverIds: string[] | null; notifyChannels: string[] | null }[]>`
    SELECT "serverIds", "notifyChannels" FROM alert_rules WHERE id = ${ruleId}`)[0];

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await prisma.user.create({ data: { id, username: id, passwordHash: "test" } });
  });
  afterAll(async () => {
    await prisma.alertRule.deleteMany({ where: { teamId: id } });
    // A run that failed half-way leaves the columns as the earlier releases had them.
    await applyMigrationSql(MIGRATION);
    await prisma.user.deleteMany({ where: { id } });
    await prisma.team.deleteMany({ where: { id } });
    await prisma.$disconnect();
  });

  it("gives them the empty list they were read as, so the rule can be edited, then refuses NULL", async () => {
    await allowNullLists();
    const rule = await prisma.alertRule.create({ data: { name: id, teamId: id, metric: "cpu_usage", operator: "gt", threshold: 80 } });
    const listed = await prisma.alertRule.create({ data: {
      name: `${id}-listed`, teamId: id, metric: "cpu_usage", operator: "gt", threshold: 80, notifyChannels: ["in_app"],
    } });
    await prisma.$executeRaw`UPDATE alert_rules SET "serverIds" = NULL, "notifyChannels" = NULL WHERE id = ${rule.id}`;
    await prisma.$executeRaw`UPDATE alert_rules SET "serverIds" = NULL WHERE id = ${listed.id}`;
    expect(await lists(rule.id)).toEqual({ serverIds: null, notifyChannels: null });

    await applyMigrationSql(MIGRATION);

    expect(await lists(rule.id)).toEqual({ serverIds: [], notifyChannels: [] });
    expect(await lists(listed.id)).toEqual({ serverIds: [], notifyChannels: ["in_app"] });
    await expect(updateAlertRule(rule.id, { threshold: 90 }, session)).resolves.toMatchObject({ threshold: 90, serverIds: [], notifyChannels: [] });
    await expect(prisma.$executeRaw`UPDATE alert_rules SET "serverIds" = NULL WHERE id = ${rule.id}`).rejects.toThrow(/serverIds/);
    await expect(prisma.$executeRaw`UPDATE alert_rules SET "notifyChannels" = NULL WHERE id = ${rule.id}`).rejects.toThrow(/notifyChannels/);

    await applyMigrationSql(MIGRATION);
    expect(await lists(rule.id)).toEqual({ serverIds: [], notifyChannels: [] });
    expect(await lists(listed.id)).toEqual({ serverIds: [], notifyChannels: ["in_app"] });
  });
});
