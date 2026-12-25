import { DownloadTaskStatus, JobStatus, type Prisma } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { selectedDownloadDrive } from "@/lib/downloads/destination";
import { taskTargetRelativePath } from "@/lib/downloads/route-helpers";
import { getStorageAccessCapabilities, getStorageAccessCapabilityKey } from "@/lib/storage/access-control";
import type { searchTerms } from "./search-terms";

// A null "from" accepts any executor status. A null "to" accepts the open-ended
// status column of a platform backup, including newly introduced values.
const download = {
  type: "download.execute", relation: "downloadTask", permission: "storage:read",
  from: null, to: Object.values(DownloadTaskStatus),
} as const;
const backup = {
  type: "backup.create", relation: "backupRecord", permission: "backup:read",
  from: null, to: null,
} as const;
const vpsBackup = {
  type: "vps-backup.create", relation: "vpsBackupRecord", permission: "server:read",
  from: JobStatus.FAILED, to: ["COMPLETED"],
} as const;
const jobDetails = [download, backup, vpsBackup];
type JobDetail = typeof jobDetails[number];

function readableJobDetails(session: TeamSession) {
  return jobDetails.filter(rule => sessionHasPermission(session, rule.permission));
}

// Prisma implements isNot with SQL NOT. Guard nullable comparisons explicitly
// so a missing creator, team or search field evaluates to false instead of NULL.
export function jobSearch(needle: string | null, terms: ReturnType<typeof searchTerms> | null): Prisma.JobWhereInput {
  if (!needle || terms?.names("job")) return {};
  const match = { contains: needle, mode: "insensitive" as const };
  const optional = { ...match, not: null };
  return { OR: [
    { id: match }, { title: match }, { type: match }, { type: { in: terms?.jobTypes ?? [] } }, { progress: optional }, { errorMessage: optional },
    ...(terms?.messageCodes ?? []).flatMap(code => [
      { progress: { contains: JSON.stringify(code) } }, { errorMessage: { contains: JSON.stringify(code) } },
    ]),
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
    download: withoutExecutor(download.type),
    backup: withoutExecutor(backup.type),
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
  const readable = readableJobDetails(session);
  const scope = <T>(rule: JobDetail, where: T) => readable.includes(rule) ? where : hidden;
  const server = serverTeamWhere(session);
  return {
    [download.relation]: { where: scope(download, { ...owner, server }), select: downloadState },
    [vpsBackup.relation]: { where: scope(vpsBackup, { server }), select: backupState },
    [backup.relation]: { where: scope(backup, owner), select: backupState },
  } satisfies Prisma.JobInclude;
}

type DetailSelection = ReturnType<typeof jobDetailSelection>;
type LinkedJob = { id: string; type: string; status: string } & Partial<Prisma.JobGetPayload<{ select: DetailSelection }>>;

/** Fetch possible overrides before pagination, or isolate differences from grouped job counts. */
export function jobDetailStatusConditions(
  session: TeamSession,
  links: DetailSelection,
  filter: "differences" | ((values: readonly string[] | null) => Record<string, unknown> | null),
) {
  const clauses: Prisma.JobWhereInput[] = [];
  for (const { type, relation, from, to } of readableJobDetails(session)) {
    const add = (status: JobStatus | null, predicate: Record<string, unknown>) => {
      clauses.push({
        type, ...(status && { status }),
        [relation]: { is: { AND: [links[relation].where, predicate] } },
      });
    };
    if (filter !== "differences") {
      const requested = filter(to);
      if (requested) add(from, requested);
    } else if (from) {
      add(from, { status: { in: to } });
    } else {
      for (const status of Object.values(JobStatus)) add(status, { status: { not: status } });
    }
  }
  return clauses;
}

/** Preserve the job id and journal while reporting a readable detail's actual outcome. */
export async function jobStatusOverrides(rows: LinkedJob[], session: TeamSession) {
  const overrides = new Map<string, { status: string; updatedAt: Date; progress: string | null; errorMessage: null }>();
  const transfers = [];
  const readable = readableJobDetails(session);
  for (const row of rows) {
    const rule = readable.find(detail => detail.type === row.type);
    if (!rule || (rule.from && rule.from !== row.status)) continue;
    const detail = row[rule.relation];
    if (!detail || detail.status === row.status) continue;
    if (rule.to && !rule.to.some(status => status === detail.status)) continue;
    if (rule === download) {
      const { downloadTask } = row;
      if (!downloadTask) continue;
      const { server, agentStorageNodeId, directStorageNodeId, targetPath } = downloadTask;
      const storageNode = selectedDownloadDrive(server, agentStorageNodeId, directStorageNodeId);
      transfers.push({ id: row.id, downloadTask, targetPath, storageNode });
    } else {
      overrides.set(row.id, { status: detail.status, updatedAt: detail.updatedAt, progress: null, errorMessage: null });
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
