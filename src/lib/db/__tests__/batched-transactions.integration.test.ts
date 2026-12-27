// @vitest-environment node
import { PrismaClient } from "@prisma/client";
import { Client, type ClientBase } from "pg";
import { describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { createPrismaPgAdapter } from "../pg-adapter";

const statement = (sql: string) => ({ sql, args: [], argTypes: [] });

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("PostgreSQL adapter transactions", () => {
  it("queues statements and release behind a blocked query while a second transaction can proceed", async () => {
    assertDisposableTestDatabase();
    const clients: ClientBase[] = [];
    const adapter = await createPrismaPgAdapter(process.env.DATABASE_URL!, {
      max: 2, onConnect: client => { clients.push(client); },
    }).connect();
    const lock = statement("SELECT pg_advisory_xact_lock(1)");
    try {
      const holder = await adapter.startTransaction();
      await holder.executeRaw(lock);
      const tx = await adapter.startTransaction();
      const sent = vi.spyOn(clients[1]!, "query");
      const batch = Promise.allSettled([
        tx.executeRaw(lock),
        tx.createSavepoint!("recover"),
        tx.executeRaw(statement("SELECT 1/0")),
        tx.rollbackToSavepoint!("recover"),
        tx.queryRaw(statement("SELECT 42")),
        tx.releaseSavepoint!("recover"),
        tx.commit(),
      ]);
      await holder.queryRaw(statement("SELECT 1"));
      const callsWhileBlocked = sent.mock.calls.length;
      const releasedWhileBlocked = adapter.underlyingDriver().idleCount;
      await holder.rollback();
      const results = await batch;
      expect(callsWhileBlocked).toBe(1);
      expect(releasedWhileBlocked).toBe(0);
      expect(results.filter(result => result.status === "rejected")).toEqual([results[2]]);
      expect(results[4]).toMatchObject({ status: "fulfilled", value: { rows: [[42]] } });
      await expect(tx.queryRaw(statement("SELECT 1"))).rejects.toMatchObject({ code: "P2028" });
    } finally {
      await adapter.dispose();
    }
  });

  it("returns the connection and preserves the database error when COMMIT itself fails", async () => {
    assertDisposableTestDatabase();
    const adapter = await createPrismaPgAdapter(process.env.DATABASE_URL!, { max: 1 }).connect();
    try {
      const tx = await adapter.startTransaction();
      await tx.executeRaw(statement(`CREATE TEMP TABLE deferred_probe (
        id int PRIMARY KEY, parent int REFERENCES deferred_probe(id) DEFERRABLE INITIALLY DEFERRED
      )`));
      await tx.executeRaw(statement("INSERT INTO deferred_probe VALUES (1, 2)"));
      await expect(tx.commit()).rejects.toMatchObject({ cause: { originalCode: "23503" } });
      // A COMMIT error can arrive before ReadyForQuery. In that case the pool
      // must discard this session. In either case its only slot must be free.
      const pool = adapter.underlyingDriver();
      expect(pool.totalCount).toBe(pool.idleCount);
      expect(await adapter.queryRaw(statement("SELECT to_regclass('pg_temp.deferred_probe') IS NULL")))
        .toMatchObject({ rows: [[true]] });
      expect(pool.idleCount).toBe(1);
    } finally {
      await adapter.dispose();
    }
  });

  it.each(["url", "pool", "server"])("keeps a later commit separate after a %s query timeout", async source => {
    const url = assertDisposableTestDatabase();
    if (source === "url") url.searchParams.set("query_timeout", "1000");
    const client = new PrismaClient({ adapter: createPrismaPgAdapter(url.href, {
      max: 1,
      query_timeout: source === "pool" ? 1_000 : undefined,
      statement_timeout: source === "server" ? 1_000 : 15_000,
    }) });
    const holder = new Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    try {
      const job = { type: "timeout", title: "timeout", payload: {} };
      const first = source + "-first", second = source + "-second";
      const pid = () => client.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      const before = await pid();
      await holder.query("SELECT pg_advisory_lock(55)");
      const work = client.$transaction(async tx => {
        await tx.job.create({ data: { ...job, id: first } });
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(55)`;
      });
      // The server cancels the statement itself. A client timeout instead leaves
      // it blocked long enough that pg drops the queued ROLLBACK as well.
      await expect(work).rejects.toThrow(source === "server" ? "57014" : "Query read timeout");
      await holder.query("SELECT pg_advisory_unlock(55)");
      const [after] = await client.$transaction([pid(), client.job.create({ data: { ...job, id: second } })]);
      const { rows } = await holder.query("SELECT id FROM jobs WHERE id = ANY($1)", [[first, second]]);
      expect(rows).toEqual([{ id: second }]);
      if (source === "server") expect(after).toEqual(before);
      else expect(after).not.toEqual(before);
    } finally {
      await holder.end();
      await client.$disconnect();
    }
  });

  it("discards a connection even if BEGIN times out before its first transaction status", async () => {
    const url = assertDisposableTestDatabase();
    const adapter = await createPrismaPgAdapter(url.href, { max: 1, query_timeout: 1_000 }).connect();
    const pool = adapter.underlyingDriver();
    try {
      // Deliver BEGIN to PostgreSQL, but withhold its reply from pg.
      pool.once("acquire", (client: Client) => client.connection.stream.pause());
      await expect(adapter.startTransaction()).rejects.toThrow("Query read timeout");
      expect(pool.totalCount).toBe(0);
      expect(await adapter.queryRaw(statement("SELECT 1"))).toMatchObject({ rows: [[1]] });
    } finally {
      await adapter.dispose();
    }
  });

  it.each(["interactive", "array"])("keeps a nested insert inside an expired %s transaction", async kind => {
    assertDisposableTestDatabase();
    // Release the row lock precisely when Prisma asks for rollback. The UPDATE can then
    // finish and the same query plan tries its nested INSERT after the rollback request.
    const closing = Promise.withResolvers<boolean>();
    const factory = createPrismaPgAdapter(process.env.DATABASE_URL!, { max: 1, statement_timeout: 15_000 });
    const client = new PrismaClient({ adapter: {
      ...factory,
      async connect() {
        const adapter = await factory.connect();
        return {
          ...adapter,
          async startTransaction(isolation) {
            const tx = await adapter.startTransaction(isolation);
            return {
              ...tx,
              rollback() {
                closing.resolve(true);
                return tx.rollback();
              },
            };
          },
        };
      },
    } });
    const holder = new Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    try {
      const id = "blocked-" + kind;
      await client.job.create({ data: { id, type: "timeout", title: "before", payload: {} } });
      const pid = () => client.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      const before = await pid();
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM jobs WHERE id = $1 FOR UPDATE", [id]);
      const update = {
        where: { id },
        data: { title: "after", events: { create: { type: "timeout", message: "late write" } } },
      };
      // Prisma can run a one-element array as an ordinary query without a batch deadline.
      const earlier = { id: id + "-earlier", type: "timeout", title: "uncommitted", payload: {} };
      const work = kind === "array"
        ? client.$transaction([client.job.create({ data: earlier }), client.job.update(update)])
        : client.$transaction(async tx => {
          await tx.job.create({ data: earlier });
          return tx.job.update(update);
        });
      const result = work.catch(error => error);
      const rollbackRequested = await Promise.race([closing.promise, result.then(() => false)]);
      const waiting = await holder.query("SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1", [before[0]!.pid]);
      await holder.query("ROLLBACK");
      expect(rollbackRequested).toBe(true);
      expect(waiting.rows[0]?.wait_event_type).toBe("Lock");
      await expect(result).resolves.toMatchObject({ code: "P2028" });
      expect(await pid()).toEqual(before);
      expect(await client.job.count({ where: { id: earlier.id } })).toBe(0);
      expect(await client.job.findUniqueOrThrow({ where: { id }, include: { events: true } }))
        .toMatchObject({ title: "before", events: [] });
    } finally {
      await holder.end();
      await client.$disconnect();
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
