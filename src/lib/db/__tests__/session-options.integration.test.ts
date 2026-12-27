// @vitest-environment node
import { PrismaClient } from "@prisma/client";
import { describe, expect, it } from "vitest";

import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { createPrismaPgAdapter, parseDatabaseSchema } from "../pg-adapter";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("the hub's database sessions", () => {
  it("run in UTC, on the configured schema and without JIT compilation", async () => {
    const [session] = await prisma.$queryRaw<Record<string, string>[]>`
      SELECT current_setting('TimeZone') AS zone, current_schema() AS schema, current_setting('jit') AS jit`;
    expect(session).toEqual({ zone: "UTC", schema: parseDatabaseSchema(process.env.DATABASE_URL!), jit: "off" });
  });

  it("preserves URL startup options and aligns raw and model queries before the first checkout", async () => {
    const url = assertDisposableTestDatabase();
    await prisma.$executeRaw`CREATE SCHEMA "Tx-private"`;
    await prisma.$executeRaw`CREATE TABLE "Tx-private".jobs (id text PRIMARY KEY)`;
    url.searchParams.set("schema", "Tx-private");
    // The final -- ends PostgreSQL's option list. Appending flags to it would break startup.
    url.searchParams.set("options", "-c statement_timeout=9000 -c timezone=Asia/Shanghai -c jit=on -c search_path=public --");
    const connected: string[] = [];
    const factory = createPrismaPgAdapter(url.href, {
      max: 1,
      async onConnect(client) {
        const { rows } = await client.query("SELECT current_schema() AS schema");
        connected.push(rows[0].schema);
      },
    });
    const adapter = await factory.connect();
    adapter.underlyingDriver().on("connect", () => connected.push("connected"));
    const scoped = new PrismaClient({ adapter: { ...factory, connect: async () => adapter } });
    try {
      expect(connected).toEqual([]);
      await scoped.$transaction(async tx => {
        const [session] = await tx.$queryRaw<Record<string, string>[]>`
          SELECT current_setting('TimeZone') AS zone, current_schema() AS schema,
                 current_setting('jit') AS jit, current_setting('statement_timeout') AS timeout`;
        expect(session).toEqual({ zone: "UTC", schema: "Tx-private", jit: "off", timeout: "9s" });
        await tx.$executeRaw`INSERT INTO jobs (id) VALUES ('scoped')`;
        expect(await tx.job.findMany({ select: { id: true } })).toEqual([{ id: "scoped" }]);
      });
      expect(connected).toEqual(["Tx-private", "connected"]);
    } finally {
      await scoped.$disconnect();
    }
  });
});
