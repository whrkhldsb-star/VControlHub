// @vitest-environment node
import type { ClientBase } from "pg";
import { describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { createPrismaPgAdapter } from "../pg-adapter";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("PostgreSQL adapter transactions", () => {
  it("queues statements and release behind a blocked query while a second transaction can proceed", async () => {
    assertDisposableTestDatabase();
    const clients: ClientBase[] = [];
    const adapter = await createPrismaPgAdapter(process.env.DATABASE_URL!, {
      max: 2, onConnect: client => { clients.push(client); },
    }).connect();
    const statement = (sql: string) => ({ sql, args: [], argTypes: [] });
    const lock = statement("SELECT pg_advisory_xact_lock(1)");
    try {
      const holder = await adapter.startTransaction();
      try {
        await holder.executeRaw(lock);
        const tx = await adapter.startTransaction();
        const sent = vi.spyOn(clients[1]!, "query");
        // With usePhantomQuery=false Prisma submits the SQL before it returns the connection.
        const batch = Promise.allSettled([
          tx.executeRaw(lock),
          tx.createSavepoint!("recover"),
          tx.executeRaw(statement("SELECT 1/0")),
          tx.rollbackToSavepoint!("recover"),
          tx.queryRaw(statement("SELECT 42")),
          tx.releaseSavepoint!("recover"),
          tx.executeRaw(statement("COMMIT")),
          tx.commit(),
        ]);
        await holder.queryRaw(statement("SELECT 1"));
        const callsWhileBlocked = sent.mock.calls.length;
        const releasedWhileBlocked = adapter.underlyingDriver().idleCount;
        await holder.executeRaw(statement("ROLLBACK"));
        const results = await batch;
        expect(callsWhileBlocked).toBe(1);
        expect(releasedWhileBlocked).toBe(0);
        expect(results.filter(result => result.status === "rejected")).toEqual([results[2]]);
        expect(results[4]).toMatchObject({ status: "fulfilled", value: { rows: [[42]] } });
        await expect(tx.queryRaw(statement("SELECT 1"))).rejects.toThrow(/closed/);
      } finally {
        await holder.rollback();
      }
    } finally {
      await adapter.dispose();
    }
  });

  it("reads related rows across a split bulk insert and rolls back every batch together", async () => {
    assertDisposableTestDatabase();
    const id = "bulk-transaction";
    const job = { id, type: "batch", title: "batch", payload: {}, teamId: id, createdBy: id };
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await prisma.user.create({ data: { id, username: id, passwordHash: "unused" } });
    // Eight bound columns per row exceed PostgreSQL's 65,535 parameters for one statement.
    const events = Array.from({ length: 8_192 }, (_, index) => ({
      id: `event-${index}`, jobId: id, type: "progress", level: "info", message: `batch ${index}`,
      workerId: "worker", payload: { index }, createdAt: new Date(index),
    }));
    const rollback = new Error("abort after reading the entire batch");
    await expect(prisma.$transaction(async tx => {
      await tx.job.create({ data: job });
      expect(await tx.jobEvent.createMany({ data: events })).toEqual({ count: events.length });
      const snapshot = await tx.job.findUniqueOrThrow({
        where: { id },
        select: {
          team: { select: { slug: true } }, creator: { select: { username: true } },
          _count: { select: { events: true } },
          events: { orderBy: { createdAt: "asc" }, select: { id: true } },
        },
      });
      expect(snapshot.team).toEqual({ slug: id });
      expect(snapshot.creator).toEqual({ username: id });
      expect(snapshot._count.events).toBe(events.length);
      expect(snapshot.events.map(row => row.id)).toEqual(events.map(row => row.id));
      throw rollback;
    }, { timeout: 30_000 })).rejects.toBe(rollback);

    expect(await prisma.job.count({ where: { id } })).toBe(0);
    expect(await prisma.jobEvent.count({ where: { jobId: id } })).toBe(0);
    // A subsequent commit can reuse keys from both ends of the rolled-back batch.
    await prisma.$transaction([
      prisma.job.create({ data: job }),
      prisma.jobEvent.createMany({ data: [events[0]!, events.at(-1)!] }),
    ]);
    expect(await prisma.jobEvent.count({ where: { jobId: id } })).toBe(2);
  });
});
