// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";
import { LOG_RETENTION_TABLES } from "../log-retention";

const MIGRATION = "20261222031300_itsm_events_finished_without_a_terminal_time";

/**
 * Retention ages a finished ITSM event from its recorded terminal time. Events finished without one get the time of
 * the upgrade (as the retention pass that first saw them did), and retention then reads the recorded time alone.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("ITSM events finished without a terminal time", () => {
  const prefix = "w5c2-itsm-" + randomUUID();
  const migrate = () => applyMigrationSql(MIGRATION, { itsm_events: `id LIKE '${prefix}%'` });
  const rows = async () => Object.fromEntries((await prisma.itsmEvent.findMany({ where: { id: { startsWith: prefix } } }))
    .map(row => [row.id.slice(prefix.length), row.payload]));

  beforeAll(() => assertDisposableTestDatabase());
  afterAll(async () => {
    await prisma.itsmEvent.deleteMany({ where: { id: { startsWith: prefix } } });
    await prisma.$disconnect();
  });

  it("get the upgrade's time, keep their payload, and become prunable once that time is old enough", async () => {
    const created = new Date("2025-01-01T00:00:00Z");
    const recorded = Date.parse("2025-02-01T00:00:00Z");
    const event = (id: string, status: string, payload: object, data: { externalId?: string; eventType?: string } = {}) => ({
      id: prefix + id, status, payload, createdAt: created, direction: "inbound", eventType: "ticket", ...data,
    });
    await prisma.itsmEvent.createMany({ data: [
      event("ok", "ok", { applied: true, action: "comment" }),
      event("ignored", "ignored", {}),
      event("failed-without-sender-id", "error", { sourceConnectionId: "connection" }),
      event("rejected", "ok", {}, { eventType: "security.rejected" }),
      // Left alone: an event that recorded its time, a failure its sender retries, an event still in flight.
      event("recorded", "ok", { terminalAtMs: recorded }),
      event("failed-with-sender-id", "error", { sourceConnectionId: "connection" }, { externalId: "retry" }),
      event("pending", "pending", {}),
    ] });
    const prunable = async (at: Date, table: "itsmEvent" | "itsmRejectedEvent" = "itsmEvent") =>
      (await LOG_RETENTION_TABLES[table].find(at, 2000)).map(({ id }) => id).filter(id => id.startsWith(prefix)).sort();
    // Only the event that recorded its time is old enough; the others carry none.
    expect(await prunable(new Date())).toEqual([prefix + "recorded"]);

    const upgrade = Date.now();
    await migrate();
    const migrated = await rows();
    const stamped = (title: string) => (migrated[title] as { terminalAtMs: number }).terminalAtMs;
    for (const title of ["ok", "ignored", "failed-without-sender-id", "rejected"]) {
      expect(stamped(title)).toBeGreaterThanOrEqual(upgrade - 1000);
      expect(stamped(title)).toBeLessThanOrEqual(Date.now() + 1000);
    }
    expect(migrated).toEqual({
      ok: { applied: true, action: "comment", terminalAtMs: stamped("ok") },
      ignored: { terminalAtMs: stamped("ignored") },
      "failed-without-sender-id": { sourceConnectionId: "connection", terminalAtMs: stamped("failed-without-sender-id") },
      rejected: { terminalAtMs: stamped("rejected") },
      recorded: { terminalAtMs: recorded },
      "failed-with-sender-id": { sourceConnectionId: "connection" },
      pending: {},
    });
    await migrate();
    expect(await rows()).toEqual(migrated);

    // Retention counts from the upgrade, not from the events' creation: a cutoff before it keeps them.
    expect(await prunable(new Date(upgrade - 1000))).toEqual([prefix + "recorded"]);
    const later = new Date(Date.now() + 2000);
    expect(await prunable(later)).toEqual([prefix + "failed-without-sender-id", prefix + "ignored", prefix + "ok", prefix + "recorded"].sort());
    expect(await prunable(later, "itsmRejectedEvent")).toEqual([prefix + "rejected"]);
  });
});
