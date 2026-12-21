// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";
import { loadOffsiteConfig } from "../offsite";

const MIGRATION = "20261222021000_offsite_numbers_stored_blank";
const KEYS = ["offsite.dailyWindowHour", "offsite.retentionDays"] as const;

/**
 * Offsite forms of earlier releases stored a blank window hour or retention for "use the default", and the hub read a
 * blank as that default. The migration removes those rows, which read as the same default, and keeps every other value.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("offsite numbers stored blank (PostgreSQL)", () => {
  let saved: Array<{ key: string; value: string; updatedBy: string | null }> = [];
  const migrate = () => applyMigrationSql(MIGRATION, { settings: `"key" IN ('${KEYS.join("', '")}')` });
  const store = (values: Partial<Record<(typeof KEYS)[number], string>>) => prisma.$transaction(Object.entries(values).map(([key, value]) =>
    prisma.setting.upsert({ where: { key }, create: { key, value }, update: { value } })));
  const stored = async () => Object.fromEntries((await prisma.setting.findMany({ where: { key: { in: [...KEYS] } } })).map((row) => [row.key, row.value]));

  beforeAll(async () => {
    assertDisposableTestDatabase();
    saved = await prisma.setting.findMany({ where: { key: { in: [...KEYS] } }, select: { key: true, value: true, updatedBy: true } });
    await prisma.setting.deleteMany({ where: { key: { in: [...KEYS] } } });
  });
  afterAll(async () => {
    await prisma.setting.deleteMany({ where: { key: { in: [...KEYS] } } });
    if (saved.length) await prisma.setting.createMany({ data: saved });
    await prisma.$disconnect();
  });

  it("removes a value JavaScript trims to nothing, which then reads as the default, and keeps the others", async () => {
    await store({ "offsite.dailyWindowHour": " \t\u00a0", "offsite.retentionDays": "45" });
    await migrate();
    expect(await stored()).toEqual({ "offsite.retentionDays": "45" });
    expect(await loadOffsiteConfig()).toMatchObject({ dailyWindowHour: 3, retentionDays: 45 });

    await store({ "offsite.dailyWindowHour": "7", "offsite.retentionDays": "\u3000\ufeff" });
    await migrate();
    expect(await stored()).toEqual({ "offsite.dailyWindowHour": "7" });
    expect(await loadOffsiteConfig()).toMatchObject({ dailyWindowHour: 7, retentionDays: 30 });

    await store({ "offsite.retentionDays": "x" });
    await migrate();
    await migrate();
    expect(await stored()).toEqual({ "offsite.dailyWindowHour": "7", "offsite.retentionDays": "x" });
  });
});
