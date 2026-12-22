// @vitest-environment node
import { afterAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db";
import { parseDatabaseSchema } from "../pg-adapter";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("the hub's database sessions", () => {
  afterAll(() => prisma.$disconnect());

  it("run in UTC, on the configured schema and without JIT compilation", async () => {
    const [session] = await prisma.$queryRaw<Record<string, string>[]>`
      SELECT current_setting('TimeZone') AS zone, current_schema() AS schema, current_setting('jit') AS jit`;
    expect(session).toEqual({ zone: "UTC", schema: parseDatabaseSchema(process.env.DATABASE_URL!), jit: "off" });
  });
});
