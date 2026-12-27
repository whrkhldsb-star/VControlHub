import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { peakConnections } from "@/lib/db/connection-budget";

type ConnectionRoom = { room: number; limiting: "server" | "database" | "role" };

/**
 * Whether PostgreSQL has room for everything the platform opens at its peak. Without it the first burst of work ends
 * in "too many clients already" for whoever comes next, a page as well as a backup.
 *
 * `room` is the least of what the server, the database and the account allow, each less what others hold of it now:
 * connections to other databases count against the account's limit, those of other accounts against the database's.
 * PostgreSQL tells an ordinary account which database and whose a connection of others is, but not its backend_type.
 */
export async function databaseConnectionRoom(db: Pick<Prisma.TransactionClient, "$queryRaw"> = prisma) {
  const [row] = await db.$queryRaw<ConnectionRoom[]>`
    WITH others AS MATERIALIZED (
      SELECT datname = current_database() AS same_database, usename = current_user AS same_account
      FROM pg_stat_activity WHERE COALESCE(backend_type, 'client backend') = 'client backend' AND datname IS NOT NULL AND usename IS NOT NULL
        AND NOT (datname = current_database() AND usename = current_user)
    )
    SELECT limiting, GREATEST(slots, 0) AS room
    FROM (VALUES
      ('server', current_setting('max_connections')::int - current_setting('superuser_reserved_connections')::int
        - COALESCE(current_setting('reserved_connections', true), '0')::int - (SELECT count(*)::int FROM others)),
      ('database', (SELECT NULLIF(datconnlimit, -1) FROM pg_database WHERE datname = current_database())
        - (SELECT count(*)::int FROM others WHERE same_database)),
      ('role', (SELECT NULLIF(rolconnlimit, -1) FROM pg_roles WHERE rolname = current_user)
        - (SELECT count(*)::int FROM others WHERE same_account))
    ) AS limits(limiting, slots)
    ORDER BY slots NULLS LAST, limiting
    LIMIT 1`;
  return { needed: peakConnections(), ...row! };
}
