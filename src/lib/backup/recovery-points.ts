import { lstat } from "node:fs/promises";
import { Prisma, type VpsBackupRecord } from "@prisma/client";
import { rawServerScope, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { createLimiter } from "@/lib/concurrency/limiter";
import { prisma } from "@/lib/db";
import { offsiteDestination, S3Client, validateOffsiteConfigForUse } from "@/lib/offsite";
import { loadOffsiteConfig } from "@/lib/settings/offsite";
import { hasBackupContent } from "./artifact";
import { resolveVpsBackupFilePath } from "./vps-backup-artifacts";
import { matchesUnversionedReceipt, type VpsOffsiteReceipt } from "./vps-offsite-receipt";

const pageSize = 10;
const batchSize = 8;
const limitHead = createLimiter(4);

type Candidate = VpsOffsiteReceipt & Pick<VpsBackupRecord,
  "id" | "serverId" | "backupType" | "fileSize" | "localPath" | "offsiteKey" | "checksumSha256"> & { finished: Date };

type Point = {
  recordId: string;
  backupType: string;
  size: string;
  finished: string;
  source: "local" | "offsite";
};

type ServerPoint = {
  id: string;
  name: string;
  point: Point | null;
  incomplete: boolean;
};

/** Seek older candidates only on servers where a newer artifact is no longer available. */
async function candidates(session: TeamSession, cursors: Map<string, Candidate | null>) {
  const positions = Array.from(cursors, ([id, last]) =>
    Prisma.sql`(${id}, ${last?.finished.toISOString() ?? null}::timestamp, ${last?.id ?? null}::text)`);
  return prisma.$queryRaw<Candidate[]>`
    SELECT v.* FROM servers s
    JOIN (VALUES ${Prisma.join(positions)}) AS cursor("serverId", finished, id) ON cursor."serverId" = s.id
    JOIN LATERAL (
      SELECT id, "serverId", "backupType", "fileSize", "localPath", "checksumSha256",
        "offsiteKey", "offsiteDestination", "offsiteVersionId", "offsiteSize", "offsiteUploadedAt",
        "offsiteEtag", "offsiteModifiedAt", COALESCE("completedAt", "createdAt") AS finished
      FROM vps_backup_records
      WHERE "serverId" = s.id AND status = 'COMPLETED' AND "checksumSha256" ~ '^[0-9a-fA-F]{64}$'
        AND ("localPath" IS NOT NULL OR "offsiteKey" IS NOT NULL)
        AND (cursor.id IS NULL OR (COALESCE("completedAt", "createdAt"), id) < (cursor.finished, cursor.id))
      ORDER BY finished DESC, id DESC LIMIT ${batchSize}
    ) v ON TRUE
    WHERE ${rawServerScope(session, "canRead")}
    ORDER BY v."serverId", v.finished DESC, v.id DESC
  `;
}

async function localCopy(record: Candidate) {
  if (!record.localPath) return false;
  try {
    const file = await lstat(resolveVpsBackupFilePath(record.localPath));
    return file.isFile() && String(file.size) === record.fileSize;
  } catch {
    return false;
  }
}

async function openDestination() {
  const config = await loadOffsiteConfig();
  if (!config.enabled || validateOffsiteConfigForUse(config).length) return null;
  return { destination: offsiteDestination(config), client: new S3Client({ ...config, timeoutMs: 3_000 }) };
}

async function remoteCopy(record: Candidate, site: Awaited<ReturnType<typeof openDestination>>, signal: AbortSignal) {
  const { offsiteKey, offsiteVersionId } = record;
  if (!offsiteKey || !site || record.offsiteDestination !== site.destination) return false;
  return limitHead(async () => {
    signal.throwIfAborted();
    const object = await site.client.headObject(offsiteKey, offsiteVersionId ?? undefined);
    if (!object || String(object.size) !== record.fileSize || record.offsiteSize !== record.fileSize) return false;
    if (!offsiteVersionId) return matchesUnversionedReceipt(record, object);
    return object.versionId === offsiteVersionId &&
      (!object.checksumSha256 || object.checksumSha256 === record.checksumSha256?.toLowerCase());
  });
}

/** On-demand metadata checks. Full content verification belongs to backup creation and drills. */
export async function listRecoveryPoints(session: TeamSession, page: number, requestSignal?: AbortSignal) {
  const servers = await prisma.server.findMany({
    where: serverTeamWhere(session), select: { id: true, name: true },
    orderBy: [{ name: "asc" }, { id: "asc" }], skip: (page - 1) * pageSize, take: pageSize + 1,
  });
  const rows: ServerPoint[] = servers.slice(0, pageSize).map(server => ({ ...server, incomplete: false, point: null }));
  const cursors = new Map<string, Candidate | null>(rows.map(server => [server.id, null]));
  const deadline = AbortSignal.timeout(10_000);
  const signal = requestSignal ? AbortSignal.any([deadline, requestSignal]) : deadline;
  let destination: ReturnType<typeof openDestination> | undefined;
  while (cursors.size && !signal.aborted) {
    const records = await candidates(session, cursors);
    await Promise.all(rows.filter(row => cursors.has(row.id)).map(async row => {
      const batch = records.filter(record => record.serverId === row.id);
      for (const record of batch) {
        if (signal.aborted) return;
        if (!record.fileSize || !hasBackupContent(Number(record.fileSize))) continue;
        const local = await localCopy(record);
        if (!local) {
          if (!record.offsiteKey) continue;
          try {
            destination ??= openDestination();
            if (!await remoteCopy(record, await destination, signal)) continue;
          } catch {
            row.incomplete = true;
            continue;
          }
        }
        row.point = {
          recordId: record.id, backupType: record.backupType, finished: record.finished.toISOString(),
          size: record.fileSize, source: local ? "local" : "offsite",
        };
        break;
      }
      if (row.point || batch.length < batchSize) cursors.delete(row.id);
      else cursors.set(row.id, batch[batch.length - 1]!);
    }));
  }
  for (const row of rows) if (cursors.has(row.id)) row.incomplete = true;
  return { rows, hasMore: servers.length > pageSize };
}
