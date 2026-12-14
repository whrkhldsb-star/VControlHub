import type { Prisma } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { selectedDownloadDrive } from "@/lib/downloads/destination";
import { taskTargetRelativePath } from "@/lib/downloads/route-helpers";
import { getStorageAccessCapabilities, getStorageAccessCapabilityKey } from "@/lib/storage/access-control";

// Prisma implements isNot with SQL NOT. Guard nullable comparisons explicitly
// so a missing creator, team or search field evaluates to false instead of NULL.
export function jobSearch(needle: string | null): Prisma.JobWhereInput {
  if (!needle || "job".includes(needle.toLowerCase())) return {};
  const match = { contains: needle, mode: "insensitive" as const };
  const optional = { ...match, not: null };
  return { OR: [
    { id: match }, { title: match }, { type: match }, { progress: optional }, { errorMessage: optional },
    { creator: { OR: [{ username: match }, { displayName: optional }] } },
  ] };
}

/**
 * Prefer the visible executor: its job:<id> deep link opens the event journal.
 * Scope the relation independently (a retry can have a different creator).
 * Unlinked details and details whose executor is outside the reader's query
 * keep their own ACLs. Apply this before both pagination and aggregation.
 */
export function detailVisibility(session: TeamSession, owner: Prisma.JobWhereInput, filter: Prisma.JobWhereInput = {}) {
  const conditions = [owner, filter];
  if (session.currentTeamId) conditions.push({ teamId: { not: null } });
  if (!sessionHasPermission(session, "team:manage")) conditions.push({ createdBy: { not: null } });
  const withoutExecutor = (type: string) => ({
    job: { isNot: { type, AND: conditions } },
  });
  return {
    download: withoutExecutor("download.execute"),
    backup: withoutExecutor("backup.create"),
  };
}

const drive = { select: { id: true, basePath: true } } as const;
const downloadState = {
  status: true, updatedAt: true, progress: true, targetPath: true, agentStorageNodeId: true, directStorageNodeId: true,
  server: { select: { storageNode: drive, agentFileShares: { select: { node: drive } } } },
} satisfies Prisma.DownloadTaskSelect;
const backupState = { status: true, updatedAt: true } satisfies Prisma.BackupRecordSelect;

/** Seeing a job grants no rights to the detail, including its status. */
export function jobDetailSelection(session: TeamSession, owner: Record<string, unknown>) {
  const hidden = { id: { in: [] } };
  return {
    downloadTask: {
      where: sessionHasPermission(session, "storage:read") ? { ...owner, server: serverTeamWhere(session) } : hidden,
      select: downloadState,
    },
    vpsBackupRecord: {
      where: sessionHasPermission(session, "server:read") ? { server: serverTeamWhere(session) } : hidden,
      select: backupState,
    },
    backupRecord: { where: sessionHasPermission(session, "backup:read") ? owner : hidden, select: backupState },
  } satisfies Prisma.JobInclude;
}

type LinkedJob = {
  id: string;
  type: string;
  status: string;
  downloadTask?: Prisma.DownloadTaskGetPayload<{ select: typeof downloadState }> | null;
  vpsBackupRecord?: Prisma.VpsBackupRecordGetPayload<{ select: typeof backupState }> | null;
  backupRecord?: Prisma.BackupRecordGetPayload<{ select: typeof backupState }> | null;
};

/** Preserve the job id and journal while reporting a readable detail's actual outcome. */
export async function jobStatusOverrides(rows: LinkedJob[], session: TeamSession) {
  const overrides = new Map<string, { status: string; updatedAt: Date; progress: string | null; errorMessage: null }>();
  const transfers = [];
  for (const { id, type, status, downloadTask, backupRecord, vpsBackupRecord } of rows) {
    if (type === "vps-backup.create" && status === "FAILED" && vpsBackupRecord?.status === "COMPLETED") {
      overrides.set(id, { status: "COMPLETED", updatedAt: vpsBackupRecord.updatedAt, progress: null, errorMessage: null });
    }
    if (type === "backup.create" && backupRecord && backupRecord.status !== status) {
      overrides.set(id, { status: backupRecord.status, updatedAt: backupRecord.updatedAt, progress: null, errorMessage: null });
    }
    if (type === "download.execute" && downloadTask && downloadTask.status !== status) {
      const { server, agentStorageNodeId, directStorageNodeId, targetPath } = downloadTask;
      const storageNode = selectedDownloadDrive(server, agentStorageNodeId, directStorageNodeId);
      transfers.push({ id, downloadTask, targetPath, storageNode });
    }
  }
  const allowed = await evaluateDownloadTargetsReadable(transfers, session);
  transfers.forEach(({ id, downloadTask }, index) => {
    if (!allowed[index]) return;
    const { status, updatedAt, progress } = downloadTask;
    overrides.set(id, { status, updatedAt, progress, errorMessage: null });
  });
  return overrides;
}

const STORAGE_CAPABILITY_BATCH_SIZE = 4_000;

/**
 * Evaluate read accessibility for a batch of download tasks/tuples using a
 * single chunked `getStorageAccessCapabilities` call instead of per-row queries.
 * Invalid/null relative paths are rejected before batching.
 */
export async function evaluateDownloadTargetsReadable(
  items: Array<{
    targetPath: string | null;
    storageNode: { id: string; basePath: string } | null;
  }>,
  session: TeamSession,
): Promise<boolean[]> {
  if (items.length === 0) return [];
  const fullSession = { username: "", mustChangePassword: false, ...session };
  const resolved: Array<{ key: string; storageNodeId: string; relativePath: string } | null> =
    items.map((item) => {
      if (!item.storageNode || !item.targetPath) return null;
      const relativePath = taskTargetRelativePath({
        targetPath: item.targetPath,
        server: { storageNode: item.storageNode },
      });
      if (relativePath === null) return null;
      const key = getStorageAccessCapabilityKey({
        storageNodeId: item.storageNode.id,
        relativePath,
      });
      if (!key) return null;
      return { key, storageNodeId: item.storageNode.id, relativePath };
    });

  const uniqueTargets = new Map<string, { storageNodeId: string; relativePath: string }>();
  for (const entry of resolved) {
    if (entry) uniqueTargets.set(entry.key, { storageNodeId: entry.storageNodeId, relativePath: entry.relativePath });
  }
  if (uniqueTargets.size === 0) {
    return items.map(() => false);
  }

  const caps = new Map<string, { canRead: boolean }>();
  const targetList = [...uniqueTargets.values()];
  for (let i = 0; i < targetList.length; i += STORAGE_CAPABILITY_BATCH_SIZE) {
    const chunk = targetList.slice(i, i + STORAGE_CAPABILITY_BATCH_SIZE);
    const chunkCaps = await getStorageAccessCapabilities({
      session: fullSession,
      targets: chunk,
    });
    for (const [k, v] of chunkCaps) caps.set(k, v);
  }

  return resolved.map((entry) => Boolean(entry && caps.get(entry.key)?.canRead));
}
