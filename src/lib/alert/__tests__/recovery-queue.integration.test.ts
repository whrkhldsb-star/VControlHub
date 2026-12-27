// @vitest-environment node
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { retryPendingRecoveries } from "../recovery-delivery";

const send = vi.hoisted(() => vi.fn(async () => ({ accepted: ["owner"], rejected: [] })));
vi.mock("@/lib/notification/platform-channels", () => ({ sendToPlatformChannel: send }));

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("alert recovery queue (PostgreSQL)", () => {
  it("delivers an eligible recovery once behind a full silent page and rechecks a changed window", async () => {
    assertDisposableTestDatabase();
    const muted = randomUUID(), active = randomUUID();
    const rules = [muted, active].map(id => ({
      id, name: id, metric: "cpu_usage", operator: "gte", threshold: 90, notifyChannels: ["email"],
      silenceWindows: id === muted ? ["00:00-00:00"] : [],
    }));
    await prisma.alertRule.createMany({ data: rules });
    const resolvedAt = new Date(Date.now() - 3_600_000);
    const row = (ruleId: string, nextNotifyAt: Date) => ({
      id: randomUUID(), fingerprint: randomUUID(), ruleId, serverName: "fleet", metric: "cpu_usage",
      operator: "gte", threshold: 90, value: 10, title: "resolved", message: "recovered",
      status: "RESOLVED" as const, resolvedAt, createdAt: new Date(resolvedAt.getTime() - 60_000),
      nextNotifyAt, notifyAttempts: 1, pendingNotifyChannels: ["email"],
    });
    const ready = row(active, new Date(Date.now() - 60_000));
    await prisma.alertIncident.createMany({ data: [...Array.from({ length: 100 }, () => row(muted, resolvedAt)), ready] });
    const retry = () => retryPendingRecoveries({ rules });
    await prisma.alertRule.update({ where: { id: active }, data: { silenceWindows: ["00:00-00:00"] } });
    await retry();
    expect(send).not.toHaveBeenCalled();
    await prisma.alertRule.update({ where: { id: active }, data: { silenceWindows: [] } });
    await Promise.all([retry(), retry()]);
    expect(send).toHaveBeenCalledOnce();
    expect(await prisma.alertIncident.findUnique({ where: { id: ready.id } })).toMatchObject({
      nextNotifyAt: null, notifyAttempts: 2, pendingNotifyChannels: [],
    });
    expect(await prisma.alertIncident.count({ where: { ruleId: muted, notifyAttempts: 1, nextNotifyAt: resolvedAt } })).toBe(100);
  });
});
