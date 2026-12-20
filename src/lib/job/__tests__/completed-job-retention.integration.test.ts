// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { pruneCompletedJobsByType } from "../service-maintenance";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("completed job history by type", () => {
  const prefix = randomUUID();
  const type = `alert.evaluate.${prefix}`;
  beforeAll(() => {
    assertDisposableTestDatabase();
  });
  afterAll(async () => { await prisma.job.deleteMany({ where: { type } }); await prisma.$disconnect(); });

  it("keeps rows queued with a retained reason out of the newest-N window until the terminal job retention", async () => {
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    const row = (id: string, completedAt: Date, reason: string) => ({
      id: prefix + id, type, title: prefix, status: "COMPLETED" as const, payload: { reason, actionId: id }, completedAt,
    });
    await prisma.job.createMany({ data: [
      row("tick-1", minutesAgo(3), "interval"),
      row("tick-2", minutesAgo(2), "interval"),
      row("tick-3", minutesAgo(1), "interval"),
      // Older than every tick: ranked with them, it would be the first to go.
      row("receipt", minutesAgo(60), "ai.ops"),
      // Older than the longest terminal job retention (365 days).
      row("expired-receipt", new Date("2000-01-01T00:00:00Z"), "ai.ops"),
    ] });
    await expect(pruneCompletedJobsByType({ type, keepLatest: 1, retainReason: "ai.ops" })).resolves.toEqual({ count: 3 });
    const left = await prisma.job.findMany({ where: { type }, select: { id: true } });
    expect(left.map(({ id }) => id.slice(prefix.length)).sort()).toEqual(["receipt", "tick-3"]);
  });
});
