import { Prisma } from "@prisma/client";
import type { SessionPayload } from "@/lib/auth/session";
import { rawActiveCustomerScope, rawServerScope } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { APP_TIME_ZONE } from "@/lib/datetime/time-zone";
import { taskTargetRelativePath } from "@/lib/downloads/route-helpers";
import { getStorageAccessCapabilities, getStorageAccessCapabilityKey } from "@/lib/storage/access-control";

type Target = { targetPath: string; server: { storageNode: { id: string; basePath: string } | null } };
export async function readableDownloadTargets(session: SessionPayload, rows: Target[]) {
  const targets = rows.map(row => {
    const relativePath = taskTargetRelativePath(row);
    return row.server.storageNode && relativePath !== null ? { storageNodeId: row.server.storageNode.id, relativePath } : null;
  });
  const caps = await getStorageAccessCapabilities({ session, targets: targets.flatMap(t => t ?? []) });
  return targets.map(t => { const key = t && getStorageAccessCapabilityKey(t); return !!key && caps.get(key)?.canRead === true; });
}

/** Active downloads of any age; terminal counts on the home page cover the last seven days.
 * Group equal ACL targets before crossing into JS; do not return partial totals on overflow. */
export async function downloadSummary(session: SessionPayload, since?: Date) {
  const totals: Record<string, number> = {};
  const days = new Map<string, { completed: number; failed: number; running: number; pending: number }>();
  const window = since ? Prisma.sql`d."createdAt" >= ${since}` : Prisma.sql`(d.status IN ('PENDING','RUNNING') OR d."updatedAt" >= ${new Date(Date.now() - 7 * 86_400_000)})`;
  const day = since ? Prisma.sql`to_char(d."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE ${APP_TIME_ZONE}, 'YYYY-MM-DD')` : Prisma.sql`NULL::text`;
  const groups = await prisma.$queryRaw<{ id: string; basePath: string; targetPath: string; day: string | null; status: string; count: number }[]>`
    SELECT n.id, n."basePath", d."targetPath", ${day} AS day, d.status, count(*)::int AS count
    FROM download_tasks d JOIN servers s ON s.id = d."serverId"
    LEFT JOIN agent_file_shares a ON a."serverId" = s.id AND a."storageNodeId" = d."agentStorageNodeId"
    JOIN "StorageNode" n ON CASE WHEN d."agentStorageNodeId" IS NOT NULL THEN n.id = a."storageNodeId"
      ELSE n."serverId" = s.id AND (d."directStorageNodeId" IS NULL OR n.id = d."directStorageNodeId") END
    WHERE ${window} AND ${rawActiveCustomerScope(session, Prisma.sql`d."teamId"`)} AND (${rawServerScope(session, "canRead")})
    GROUP BY 1,2,3,4,5 LIMIT 4001`;
  if (groups.length > 4000) throw new RangeError("Dashboard download target budget exceeded");
  const allowed = await readableDownloadTargets(session, groups.map(row => ({ ...row, server: { storageNode: row } })));
  groups.forEach((row, index) => {
    if (!allowed[index]) return;
    totals[row.status] = (totals[row.status] ?? 0) + row.count;
    if (!row.day) return;
    const bucket = days.get(row.day) ?? { completed: 0, failed: 0, running: 0, pending: 0 };
    const field = row.status.toLowerCase();
    if (field === "completed" || field === "failed" || field === "running" || field === "pending") bucket[field] += row.count;
    days.set(row.day, bucket);
  });
  return { totals, days: [...days.keys()].sort().map(date => ({ date, ...days.get(date)! })) };
}
