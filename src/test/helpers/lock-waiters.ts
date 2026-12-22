import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";

/** The database session a transaction runs in: who waits for its locks can be told from everybody else who waits. */
export async function sessionOf(tx: Pick<Prisma.TransactionClient, "$queryRaw">): Promise<number> {
  const [row] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  return row!.pid;
}

/**
 * Waits until `count` sessions queue behind the locks of session `holder`, directly or behind one another, with a
 * statement that contains `statement`. Files share one database, and CI's coverage run has two of them at work at a
 * time: a test that waited for any waiting session went on as soon as another file's session waited for something.
 */
export async function waitForWaitersBehind(holder: number, { count = 1, statement = "" } = {}): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const [row] = await prisma.$queryRaw<{ waiting: number }[]>`
      WITH RECURSIVE waiting(pid) AS (
        SELECT pid FROM pg_stat_activity WHERE ${holder}::int = ANY(pg_blocking_pids(pid))
        UNION SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid = ANY(pg_blocking_pids(a.pid))
      )
      SELECT count(*)::int AS waiting FROM waiting JOIN pg_stat_activity USING (pid) WHERE position(${statement} IN query) > 0`;
    if (row!.waiting >= count) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`fewer than ${count} sessions wait behind session ${holder}`);
}
