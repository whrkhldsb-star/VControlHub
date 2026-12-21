// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";
import { getSettingUpdateMetadata } from "../service";

const MIGRATION = "20261222020900_settings_rows_before_recorded_writers";

/**
 * Rows written before the writer column were credited to the "settings.update" audit entry written within the minute
 * after their last change. The migration records that writer on the row once, and the settings page reads the row.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("settings rows written before their writer was recorded (PostgreSQL)", () => {
  const id = `w5b-writers-${randomUUID()}`;
  const [alice, bob] = [`${id}-alice`, `${id}-bob`];
  const key = (name: string) => `${id}.${name}`;
  const saved = new Date("2026-10-01T12:00:00.000Z");
  const at = (seconds: number) => new Date(saved.getTime() + seconds * 1000);
  const migrate = () => applyMigrationSql(MIGRATION, { settings: `"key" LIKE '${id}.%'`, audit_logs: `"actorId" IN ('${alice}', '${bob}')` });
  const writers = async () => Object.fromEntries((await prisma.setting.findMany({ where: { key: { startsWith: `${id}.` } } }))
    .map((row) => [row.key.slice(id.length + 1), row.updatedBy]));

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.user.createMany({ data: [alice, bob].map((user) => ({ id: user, username: user, passwordHash: "fixture", displayName: user.endsWith("alice") ? "Alice" : "Bob" })) });
    await prisma.setting.createMany({ data: ["after", "before", "newest-in-window", "too-late", "recorded"].map((name) => ({
      key: key(name), value: name, updatedAt: saved, updatedBy: name === "recorded" ? bob : null,
    })) });
    const entry = (actorId: string, seconds: number, ...names: string[]) =>
      ({ actorId, actorType: "USER" as const, action: "settings.update", createdAt: at(seconds), detail: { keys: names.map(key) } });
    await prisma.auditLog.createMany({ data: [
      entry(alice, 10, "after", "recorded"),
      entry(bob, -2, "before"),
      entry(alice, 10, "newest-in-window"), entry(bob, 40, "newest-in-window"), entry(alice, 90, "newest-in-window"),
      entry(alice, 70, "too-late"),
    ] });
  });
  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { actorId: { in: [alice, bob] } } });
    await prisma.setting.deleteMany({ where: { key: { startsWith: `${id}.` } } });
    await prisma.user.deleteMany({ where: { id: { in: [alice, bob] } } });
    await prisma.$disconnect();
  });

  it("records the writer of the entry written within the minute after the change, and no other", async () => {
    await migrate();

    const expected = { after: alice, before: null, "newest-in-window": bob, "too-late": null, recorded: bob };
    expect(await writers()).toEqual(expected);
    const shown = await getSettingUpdateMetadata([key("after"), key("too-late")]);
    expect(shown[key("after")]).toEqual({ updatedAt: saved, actorId: alice, actorName: "Alice" });
    expect(shown[key("too-late")]).toEqual({ updatedAt: saved, actorId: null, actorName: null });
    expect(await prisma.auditLog.count({ where: { actorId: { in: [alice, bob] } } })).toBe(6);

    await migrate();
    expect(await writers()).toEqual(expected);
  });
});
