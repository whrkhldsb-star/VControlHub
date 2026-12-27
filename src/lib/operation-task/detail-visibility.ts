import { DownloadTaskStatus, JobStatus, type Prisma } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { isGlobalTeamManager, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { selectedDownloadDrive } from "@/lib/downloads/destination";
import { byteProgressPercent } from "@/lib/format/bytes";
import { taskTargetRelativePath } from "@/lib/downloads/route-helpers";
import { getStorageAccessCapabilities, getStorageAccessCapabilityKey } from "@/lib/storage";
import { backupRecordHref, downloadTaskHref } from "@/lib/ui/deep-links";
import type { OperationTask } from "./dto";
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

/** Keep error text, counters and action ids out of the aggregate queries. */
export function jobListDetailSelection(session: TeamSession, owner: Record<string, unknown>) {
  const links = jobDetailSelection(session, owner);
  return {
    ...links,
    downloadTask: { ...links.downloadTask, select: {
      ...downloadState, id: true, serverId: true, errorMessage: true, completedBytes: true, totalBytes: true,
    } },
    backupRecord: { ...links.backupRecord, select: { ...backupState, id: true, errorMessage: true } },
  } satisfies Prisma.JobInclude;
}
type DetailRow = Prisma.JobGetPayload<{ select: DetailSelection }>;
type ListDetailRow = Prisma.JobGetPayload<{ select: ReturnType<typeof jobListDetailSelection> }>;
type LinkedJob = { id: string; type: string; status: string; updatedAt?: Date; progress?: string | null; errorMessage?: string | null }
  & (Partial<DetailRow> | Partial<ListDetailRow>);
export type SourceLinks = Pick<OperationTask, "href" | "action">;

export function backupLinks(session: TeamSession, detail: { id: string; status: string }): SourceLinks {
  if (!isGlobalTeamManager(session) || !sessionHasPermission(session, "backup:read")) return {};
  const href = backupRecordHref(detail.id);
  if (detail.status === "FAILED" && sessionHasPermission(session, "backup:create")) {
    return { href, action: { kind: "retryBackup", id: detail.id } };
  }
  return { href };
}

export function downloadProgress(task: {
  status: string; progress: string | null; completedBytes: string | null; totalBytes: string | null;
}) {
  // A relay can still be publishing its files after every byte has arrived.
  if (task.progress && !/^\d+(?:\.\d+)?%$/.test(task.progress)) return task.progress;
  if (task.status === "RUNNING" && task.completedBytes && Number(task.totalBytes) > 0) {
    return `${byteProgressPercent(task.completedBytes, task.totalBytes)}%`;
  }
  return task.progress;
}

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
  const overrides = new Map<string, {
    status: string; updatedAt: Date; progress: string | null; errorMessage: string | null; sourceLinks?: SourceLinks;
  }>();
  const transfers = [];
  const readable = readableJobDetails(session);
  for (const row of rows) {
    const rule = readable.find(detail => detail.type === row.type);
    if (!rule || (rule.from && rule.from !== row.status)) continue;
    const detail = row[rule.relation];
    if (!detail || (detail.status === row.status && !("id" in detail))) continue;
    if (rule.to && !rule.to.some(status => status === detail.status)) continue;
    if (rule === download) {
      const { downloadTask } = row;
      if (!downloadTask) continue;
      const { server, agentStorageNodeId, directStorageNodeId, targetPath } = downloadTask;
      const storageNode = selectedDownloadDrive(server, agentStorageNodeId, directStorageNodeId);
      transfers.push({ row, downloadTask, targetPath, storageNode });
    } else if (rule === backup && row.backupRecord && "id" in row.backupRecord) {
      const record = row.backupRecord;
      const same = row.status === record.status;
      overrides.set(row.id, {
        status: record.status, updatedAt: same && row.updatedAt ? row.updatedAt : record.updatedAt,
        progress: same ? row.progress ?? null : null,
        errorMessage: record.errorMessage || (same ? row.errorMessage ?? null : null),
        sourceLinks: backupLinks(session, record),
      });
    } else {
      overrides.set(row.id, { status: detail.status, updatedAt: detail.updatedAt, progress: null, errorMessage: null });
    }
  }
  const links = await visibleDownloadLinks(transfers, session);
  transfers.forEach(({ row, downloadTask }, index) => {
    const sourceLinks = links[index];
    if (!sourceLinks) return;
    const { status, updatedAt } = downloadTask;
    const same = row.status === status;
    const progress = "id" in downloadTask ? downloadProgress(downloadTask) : downloadTask.progress;
    const errorMessage = "id" in downloadTask ? downloadTask.errorMessage : null;
    overrides.set(row.id, {
      status, updatedAt: same && row.updatedAt ? row.updatedAt : updatedAt,
      progress: progress || (same ? row.progress ?? null : null),
      errorMessage: errorMessage || (same ? row.errorMessage ?? null : null),
      sourceLinks,
    });
  });
  return overrides;
}

const STORAGE_CAPABILITY_BATCH_SIZE = 4_000;
type Destination = { targetPath: string | null; storageNode: { id: string; basePath: string } | null };

/**
 * Evaluate read accessibility for a batch of download tasks/tuples using a
 * single chunked `getStorageAccessCapabilities` call instead of per-row queries.
 * Invalid/null relative paths are rejected before batching.
 */
async function downloadCapabilities(items: Destination[], session: TeamSession) {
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
  const caps: Awaited<ReturnType<typeof getStorageAccessCapabilities>> = new Map();
  const targetList = [...uniqueTargets.values()];
  for (let i = 0; i < targetList.length; i += STORAGE_CAPABILITY_BATCH_SIZE) {
    const chunk = targetList.slice(i, i + STORAGE_CAPABILITY_BATCH_SIZE);
    const chunkCaps = await getStorageAccessCapabilities({
      session: fullSession,
      targets: chunk,
    });
    for (const [k, v] of chunkCaps) caps.set(k, v);
  }

  return resolved.map((entry) => entry && caps.get(entry.key));
}

export async function evaluateDownloadTargetsReadable(items: Destination[], session: TeamSession): Promise<boolean[]> {
  return (await downloadCapabilities(items, session)).map(cap => Boolean(cap?.canRead));
}

/** Null hides the detail entirely. Aggregates ask for readability alone and never query connect grants. */
export async function visibleDownloadLinks(
  items: Array<Destination & { downloadTask: { status: string; serverId?: string; id?: string } }>,
  session: TeamSession,
): Promise<Array<SourceLinks | null>> {
  const caps = await downloadCapabilities(items, session);
  const write = sessionHasPermission(session, "storage:write");
  const candidates = new Map<number, string>();
  const links = items.map(({ downloadTask: { id, status, serverId } }, index): SourceLinks | null => {
    const cap = caps[index];
    if (!cap?.canRead) return null;
    if (!id) return {};
    const source: SourceLinks = { href: downloadTaskHref(id) };
    if (!write || !serverId) return source;
    if (cap.canDelete && (status === "PENDING" || status === "RUNNING")) source.action = { kind: "cancelDownload", id };
    if (cap.canWrite && (status === "FAILED" || status === "CANCELLED")) source.action = { kind: "retryDownload", id };
    if (source.action) candidates.set(index, serverId);
    return source;
  });
  if (candidates.size && !isGlobalTeamManager(session)) {
    const servers = await prisma.server.findMany({
      where: { id: { in: [...new Set(candidates.values())] }, ...serverTeamWhere(session, "connect") },
      select: { id: true },
    });
    const connectable = new Set(servers.map(server => server.id));
    for (const [index, serverId] of candidates) {
      if (!connectable.has(serverId)) delete links[index]!.action;
    }
  }
  return links;
}
