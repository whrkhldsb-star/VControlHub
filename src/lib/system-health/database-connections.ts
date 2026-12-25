import { prisma } from "@/lib/db";
import { peakConnections } from "@/lib/db/connection-budget";

/**
 * Whether PostgreSQL has room for everything the platform opens at its peak. Without it the first burst of work ends
 * in "too many clients already" for whoever comes next, a page as well as a backup.
 *
 * `room` is what the server grants ordinary accounts, less what others hold right now, and at most what the database
 * or the account is limited to by itself.
 */
export async function databaseConnectionRoom(): Promise<{ needed: number; room: number }> {
  const [row] = await prisma.$queryRaw<{ room: number }[]>`
    SELECT LEAST(
      current_setting('max_connections')::int - current_setting('superuser_reserved_connections')::int
        - COALESCE(current_setting('reserved_connections', true), '0')::int
        - (SELECT count(*)::int FROM pg_stat_activity WHERE backend_type = 'client backend'
             AND NOT (datname = current_database() AND usename = current_user)),
      (SELECT NULLIF(datconnlimit, -1) FROM pg_database WHERE datname = current_database()),
      (SELECT NULLIF(rolconnlimit, -1) FROM pg_roles WHERE rolname = current_user)
    ) AS room`;
  return { needed: peakConnections(), room: row!.room };
}
