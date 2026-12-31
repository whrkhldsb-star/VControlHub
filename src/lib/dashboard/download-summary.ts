import { Prisma } from "@prisma/client";
import type { SessionPayload } from "@/lib/auth/session";
import { rawActiveCustomerScope, rawServerScope } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { APP_TIME_ZONE } from "@/lib/datetime/time-zone";
import { evaluateDownloadTargetsReadable } from "@/lib/downloads";

type Group = { id: string; basePath: string; targetPath: string; day: string; status: string; count: number };
const PAGE_SIZE = 4_000;

async function* downloadGroups(session: SessionPayload, since?: Date, asOf = new Date()) {
  const window = since ? Prisma.sql`d."createdAt" BETWEEN ${since} AND ${asOf}` : Prisma.sql`(d.status IN ('PENDING','RUNNING') OR d."updatedAt" >= ${new Date(Date.now() - 7 * 86_400_000)})`;
  const day = since ? Prisma.sql`to_char(d."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE ${APP_TIME_ZONE}, 'YYYY-MM-DD')` : Prisma.sql`''::text`;
  let last: Group | undefined;
  do {
    // Keep all statuses of a destination and day together. A change of status
    // between pages must not move that task across the cursor.
    const after: Prisma.Sql = last
      ? Prisma.sql`AND (n.id, d."targetPath", ${day}) > (${last.id}, ${last.targetPath}, ${last.day})`
      : Prisma.empty;
    const groups: Group[] = await prisma.$queryRaw`
      SELECT n.id, n."basePath", d."targetPath", ${day} AS day, d.status, count(*)::int AS count
      FROM download_tasks d JOIN servers s ON s.id = d."serverId"
      LEFT JOIN agent_file_shares a ON a."serverId" = s.id AND a."storageNodeId" = d."agentStorageNodeId"
      LEFT JOIN "StorageNode" direct ON d."agentStorageNodeId" IS NULL AND direct."serverId" = s.id
        AND (d."directStorageNodeId" IS NULL OR direct.id = d."directStorageNodeId")
      JOIN "StorageNode" n ON n.id = COALESCE(a."storageNodeId", direct.id)
      WHERE ${window} AND ${rawActiveCustomerScope(session, Prisma.sql`d."teamId"`)} AND (${rawServerScope(session, "canRead")})
        ${after}
      GROUP BY 1,2,3,4,5 ORDER BY 1,3,4 FETCH FIRST ${PAGE_SIZE} ROWS WITH TIES`;
    if (groups.length) yield groups;
    last = groups.length >= PAGE_SIZE ? groups.at(-1) : undefined;
  } while (last);
}

/** Active downloads of any age; terminal counts on the home page cover the last seven days. */
export async function downloadSummary(session: SessionPayload, since?: Date, asOf = new Date()) {
  const totals: Record<string, number> = {};
  const days = new Map<string, { completed: number; failed: number; running: number; pending: number }>();
  for await (const groups of downloadGroups(session, since, asOf)) {
    const allowed = await evaluateDownloadTargetsReadable(groups.map(row => ({ targetPath: row.targetPath, storageNode: row })), session);
    groups.forEach((row, index) => {
      if (!allowed[index]) return;
      totals[row.status] = (totals[row.status] ?? 0) + row.count;
      if (!row.day) return;
      const bucket = days.get(row.day) ?? { completed: 0, failed: 0, running: 0, pending: 0 };
      const field = row.status.toLowerCase();
      if (field === "completed" || field === "failed" || field === "running" || field === "pending") bucket[field] += row.count;
      days.set(row.day, bucket);
    });
  }
  return { totals, days: [...days.keys()].sort().map(date => ({ date, ...days.get(date)! })) };
}
