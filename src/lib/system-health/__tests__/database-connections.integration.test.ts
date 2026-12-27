import { afterEach, expect, it, vi } from "vitest";
import { Client } from "pg";

import { prisma } from "@/lib/db";
import { databaseConnectionRoom } from "../database-connections";

const live = process.env.RUN_DATABASE_INTEGRATION_TESTS === "1";
const neighbour = `vch_neighbour_${process.pid}`;
afterEach(() => { vi.unstubAllEnvs(); });

it.skipIf(!live)("reads from PostgreSQL what is left for the platform, and counts what others hold", async () => {
  const before = await databaseConnectionRoom();
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const { rows: [server] } = await client.query<{ ordinary: number }>(`SELECT current_setting('max_connections')::int
      - current_setting('superuser_reserved_connections')::int - COALESCE(current_setting('reserved_connections', true), '0')::int AS ordinary`);
    expect(before.limiting).toBe("server");
    expect(before.room).toBeGreaterThan(0);
    expect(before.room).toBeLessThanOrEqual(server!.ordinary);
    // The platform's own connections are part of what it needs, not of what others take.
    const other = new Client({ connectionString: process.env.DATABASE_URL!.replace(/\/[^/?]+(\?|$)/, "/postgres$1") });
    await other.connect();
    try { expect((await databaseConnectionRoom()).room).toBeLessThan(server!.ordinary); } finally { await other.end(); }
    await client.query(`ALTER DATABASE "${client.database}" CONNECTION LIMIT 7`);
    expect(await databaseConnectionRoom()).toMatchObject({ room: 7, limiting: "database" });
    // Another account in the same database takes one of its seven.
    await client.query(`CREATE ROLE "${neighbour}" LOGIN PASSWORD 'next-door'`);
    const guest = new Client({ connectionString: process.env.DATABASE_URL!.replace(/\/\/[^@]*@/, `//${neighbour}:next-door@`) });
    await guest.connect();
    try { expect((await databaseConnectionRoom()).room).toBe(6); } finally { await guest.end(); }
    // An installation's own account is an ordinary one: PostgreSQL shows it less of the others' connections, and they count all the same.
    await prisma.$transaction(async (tx) => {
      const [held] = await tx.$queryRaw<{ count: number }[]>`SELECT count(*)::int FROM pg_stat_activity
        WHERE backend_type = 'client backend' AND datname = current_database()`;
      await tx.$executeRawUnsafe(`SET LOCAL ROLE "${neighbour}"`);
      expect(await databaseConnectionRoom(tx)).toMatchObject({ room: 7 - held!.count, limiting: "database" });
    });
    await client.query(`ALTER ROLE "${neighbour}" CONNECTION LIMIT 1`);
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL ROLE "${neighbour}"`);
      expect(await databaseConnectionRoom(tx)).toMatchObject({ room: 1, limiting: "role" });
    });
  } finally {
    await client.query(`ALTER DATABASE "${client.database}" CONNECTION LIMIT -1`);
    await client.query(`DROP ROLE IF EXISTS "${neighbour}"`);
    await client.end();
  }
});
