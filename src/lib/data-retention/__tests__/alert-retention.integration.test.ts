// @vitest-environment node
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { intentKey } from "@/lib/alert/delivery-intent";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { LOG_RETENTION_TABLES } from "../log-retention";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("alert retention (PostgreSQL)", () => {
  it("rechecks reopened rounds, retries and cooldowns, removing receipts only for expired incidents", async () => {
    assertDisposableTestDatabase();
    const active = randomUUID(), disabled = randomUUID();
    await prisma.alertRule.createMany({ data: [active, disabled].map(id => ({
      id, name: id, enabled: id === active, metric: "cpu_usage", operator: "gte", threshold: 90,
      cooldownMinutes: 7 * 1_440,
    })) });
    const before = new Date(Date.now() - 86_400_000);
    const old = new Date(before.getTime() - 86_400_000);
    const later = new Date(Date.now() + 60_000);
    const incident = (id: string) => ({
      id, fingerprint: randomUUID(), ruleId: active, metric: "cpu_usage", operator: "gte",
      threshold: 90, value: 10, serverName: "fleet", title: "resolved", message: "over",
      status: "RESOLVED" as const, resolvedAt: old,
    });
    await prisma.alertIncident.createMany({ data: [
      incident("settled"), incident("settled-more"), incident("reopened"), incident("claimed"),
      { ...incident("cooldown"), lastNotifiedAt: old },
      { ...incident("retry"), nextNotifyAt: old, pendingNotifyChannels: ["email"] },
      { ...incident("disabled"), ruleId: disabled, nextNotifyAt: old },
      { ...incident("inflight"), ruleId: disabled, nextNotifyAt: later },
      { ...incident("removed-host"), serverId: "gone", nextNotifyAt: old },
      { ...incident("boundary"), resolvedAt: before },
      { ...incident("ack"), status: "ACKNOWLEDGED" },
    ] });
    const records = (id: string) => [intentKey(active, id), intentKey(active, id) + ".inbox." + "a".repeat(64)];
    const keys = ["settled", "settled-more", "claimed", "reopened"].flatMap(records);
    await prisma.setting.createMany({ data: keys.map(key => ({ key, value: "receipt" })) });
    const retention = LOG_RETENTION_TABLES.alertIncident;
    const ids = (await retention.find(before, 2_000)).map(row => row.id);
    expect(ids.sort()).toEqual(["claimed", "disabled", "removed-host", "reopened", "settled", "settled-more"]);
    await prisma.alertIncident.update({ where: { id: "reopened" }, data: { status: "OPEN", resolvedAt: null } });
    await prisma.alertIncident.update({ where: { id: "claimed" }, data: { nextNotifyAt: later } });
    await prisma.alertIncident.update({ where: { id: "settled-more" }, data: { resolvedAt: new Date() } });
    expect(await retention.remove(ids, before)).toEqual({ count: 3 });
    expect(await retention.remove(ids, before)).toEqual({ count: 0 });
    const remaining = await prisma.setting.findMany({ where: { key: { in: keys } }, select: { key: true } });
    expect(remaining.map(row => row.key).sort()).toEqual(["settled-more", "claimed", "reopened"].flatMap(records).sort());
  });
});
