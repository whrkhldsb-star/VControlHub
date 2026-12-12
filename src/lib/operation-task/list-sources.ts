import { CommandRequestStatus, DownloadTaskStatus, JobStatus, Prisma, SyncJobStatus, type Job } from "@prisma/client";
import { activeCustomerTeamWhere, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { RECENT_COMMAND_LOG_LIMIT } from "@/lib/command/visibility";
import { downloadDriveSelect, resolveTaskDrive } from "@/lib/downloads/destination";
import { filterSyncHistory, syncVisibility, visibleSyncPaths } from "@/lib/sync/service-crud";
import { prisma } from "@/lib/db";
import { filterLegacyJobTargets, jobVisibilityWhere } from "@/lib/job/visibility";
import { detailVisibility, jobDetailSelection, jobSearch, jobStatusOverrides } from "./detail-visibility";
import {
  computeUnfilteredOperationTaskCounts,
  deploymentStatusWhere,
  evaluateDownloadTargetsReadable,
  FOLDABLE_COMPLETED_JOB_TYPES,
  KNOWN_RAW_STATUSES,
  mapOperationStatus,
  NOT_A_DEPLOYMENT_COMMAND,
  rawStatusWhere,
  type WhereClause,
} from "./counts";
import type { OperationTaskListFilters, OperationTaskListOptions, OperationTaskStatus } from "./dto";

export type JobTaskRow = Omit<Job, "status"> & {
  status: string;
  foldedCount?: number;
  creator?: { username: string; displayName: string | null } | null;
  _count?: { events: number };
};
// Output columns are deliberately NOT selected here: stdout/stderr are capped
// at 256 KB each by the command output limit, and a page of 200 requests used
// to drag ~200 MB out of Postgres for a three-line preview. The bounded tails
// are fetched separately by `fetchTargetOutputTails`.
const commandTargetSelect = {
  id: true, status: true, finishedAt: true, executionChannel: true, fallbackReason: true, outcomeUnknown: true,
  server: { select: { name: true, teamId: true } },
} satisfies Prisma.CommandTargetSelect;
function commandTaskInclude(session: TeamSession) {
  return {
    requester: { select: { username: true, displayName: true } },
    targets: { where: { server: serverTeamWhere(session) }, take: 2, orderBy: { finishedAt: "desc" }, select: commandTargetSelect },
    executionLogs: { take: RECENT_COMMAND_LOG_LIMIT, orderBy: { createdAt: "desc" }, select: { serverId: true, summary: true } },
    scheduledTaskRuns: { take: 1, select: { scheduledTask: { select: { name: true } } } },
  } satisfies Prisma.CommandRequestInclude;
}
export type CommandTaskRow = Prisma.CommandRequestGetPayload<{ include: ReturnType<typeof commandTaskInclude> }>;

/** syncJobOperationStatus, inverted: IDLE is "pending" until the first run. */
function syncStatusWhere(statuses: ReadonlySet<OperationTaskStatus>): WhereClause | null {
  const clauses: WhereClause[] = [];
  const nonIdle = Object.values(SyncJobStatus).filter((value) => value !== "IDLE" && statuses.has(mapOperationStatus(value)));
  if (nonIdle.length) clauses.push({ status: { in: nonIdle } });
  if (statuses.has("pending")) clauses.push({ status: "IDLE", lastSyncAt: null });
  if (statuses.has("completed")) clauses.push({ status: "IDLE", lastSyncAt: { not: null } });
  return clauses.length ? { OR: clauses } : null;
}

export function normalizeStatusFilter(status: OperationTaskListFilters["status"]) {
  if (!status) return null;
  return new Set(Array.isArray(status) ? status : [status]);
}

export function normalizeTaskTypeFilter(taskType: string | undefined) {
  const value = taskType?.trim();
  return value ? value : null;
}

export async function readOperationTaskSources(options: OperationTaskListOptions, session: TeamSession, limit: number) {
  const teamScope = activeCustomerTeamWhere(session);
  const jobsWhere = jobVisibilityWhere(session);
  const canReadTeamTasks = sessionHasPermission(session, "team:manage");
  const scopedWhere = (ownerField: string): Record<string, unknown> => {
    if (canReadTeamTasks) return teamScope;
    return { AND: [teamScope, { [ownerField]: session.userId }] };
  };

  // Filters are pushed into every source query BEFORE `take`. Filtering the
  // merged newest-N rows afterwards (as before) hid an old RUNNING/FAILED task
  // behind any burst of newer ones. The in-memory filter below stays as the
  // authoritative check. With the "attention" sort and no status filter, the
  // attention rows of each source are fetched in addition to the newest rows
  // so a long-stuck task is still ranked first — one pass per attention
  // level, so a hundred newer pending tasks cannot push an older failure out
  // of the candidates before the ranking sees it.
  const requestedStatuses = normalizeStatusFilter(options.status);
  const taskType = normalizeTaskTypeFilter(options.taskType);
  const attentionLevels: Array<ReadonlySet<OperationTaskStatus>> = (["failed", "running", "pending"] as const)
    .map((status) => new Set<OperationTaskStatus>([status]));
  const statusPasses: Array<ReadonlySet<OperationTaskStatus> | null> = requestedStatuses
    ? options.sort === "attention" ? [...requestedStatuses].map(status => new Set([status])) : [requestedStatuses]
    : options.sort === "attention" ? [null, ...attentionLevels] : [null];
  /** Run one source query per status pass and merge by id (newest first). */
  async function fetchSource<T extends { id: string; createdAt: Date }>(
    owner: string | Prisma.JobWhereInput,
    statusWhere: (statuses: ReadonlySet<OperationTaskStatus>) => WhereClause | null,
    extraWhere: WhereClause | null,
    run: (where: WhereClause, statuses: ReadonlySet<OperationTaskStatus> | null) => Promise<T[]>,
  ): Promise<T[]> {
    if (extraWhere === null) return [];
    const merged = new Map<string, T>();
    for (const statuses of statusPasses) {
      const status = statuses ? statusWhere(statuses) : {};
      if (status === null) continue;
      const scope = typeof owner === "string" ? scopedWhere(owner) : owner;
      const parts = [scope, status, extraWhere].filter((part) => Object.keys(part).length > 0);
      for (const row of await run(parts.length <= 1 ? (parts[0] ?? {}) : { AND: parts }, statuses)) merged.set(row.id, row);
    }
    return [...merged.values()].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }
  // Only jobs and backups carry a task type; other sources cannot match one.
  const typedWhere = taskType ? { type: taskType } : {};
  const untypedWhere = taskType ? null : {};
  // ACLs and folding can discard a whole source page. Continue in the same
  // stable database order until this source has enough distinct visible rows.
  async function pageVisible<T extends { id: string }>(
    read: (cursor?: string) => Promise<T[]>,
    filter: (rows: T[]) => Promise<T[]>,
  ) {
    const result: T[] = [];
    let cursor: string | undefined;
    do {
      const page = await read(cursor);
      const rows = await filter(page);
      result.push(...rows);
      cursor = page.length === limit ? page.at(-1)?.id : undefined;
    } while (cursor && result.length < limit);
    return result;
  }
  const paging = (cursor?: string) => ({
    take: limit, orderBy: [{ createdAt: "desc" as const }, { id: "desc" as const }],
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  });
  const links = jobDetailSelection(session, scopedWhere("createdBy"));
  async function readJobs(where: WhereClause, statuses: ReadonlySet<OperationTaskStatus> | null) {
    const visible = new Map<string, JobTaskRow>();
    let cursor: string | undefined;
    do {
      const rows = await prisma.job.findMany({ where, ...paging(cursor),
        include: { ...links, creator: { select: { username: true, displayName: true } }, _count: { select: { events: true } } } });
      const allowed = await filterLegacyJobTargets(rows, session);
      const overrides = await jobStatusOverrides(allowed, session);
      for (const job of allowed) {
        const row = { ...job, ...overrides.get(job.id) };
        if (row.type === "archive-extraction-intent") continue;
        if (statuses && !statuses.has(mapOperationStatus(row.status))) continue;
        if (row.status === "COMPLETED" && FOLDABLE_COMPLETED_JOB_TYPES.has(row.type)) {
          const key = `fold:${row.type}`;
          const representative = visible.get(key);
          if (representative) representative.foldedCount = (representative.foldedCount ?? 1) + 1;
          else visible.set(key, { ...row, foldedCount: 1 });
        } else visible.set(row.id, row);
      }
      cursor = rows.length === limit ? rows.at(-1)?.id : undefined;
    } while (cursor && visible.size < limit);
    return [...visible.values()];
  }
  const canReadServers = !session || sessionHasPermission(session, "server:read");
  const canApproveCommands = !session || sessionHasPermission(session, "command:approve");
  const canReadCommands = !session || sessionHasPermission(session, "command:read");
  const mergeWhere = (base: WhereClause | null, extra: WhereClause | null): WhereClause | null => {
    if (base === null || extra === null) return null;
    const parts = [base, extra].filter((part) => Object.keys(part).length > 0);
    if (parts.length === 0) return {};
    return parts.length === 1 ? parts[0]! : { AND: parts };
  };
  const needle = options.q?.trim() || null;
  const needleLower = needle?.toLowerCase() ?? "";
  const ci = needle ? { contains: needle, mode: "insensitive" as const } : null;
  const creatorCi = ci ? { OR: [{ username: ci }, { displayName: ci }] } : null;
  const awaitingApproval = Boolean(options.awaitingApproval);

  const jobSearchWhere = jobSearch(needle);
  // Fetch both possible buckets before take. The path ACL decides which one
  // applies, so readJobs continues paging past rejected candidates.
  function jobStatusWhere(statuses: ReadonlySet<OperationTaskStatus>) {
    const own = rawStatusWhere(statuses, Object.values(JobStatus), false);
    const download = rawStatusWhere(statuses, Object.values(DownloadTaskStatus), false);
    const backup = rawStatusWhere(statuses, KNOWN_RAW_STATUSES, true);
    const clauses: Prisma.JobWhereInput[] = own ? [own] : [];
    if (canReadStorage && download) clauses.push({
      type: "download.execute", downloadTask: { is: { AND: [links.downloadTask.where, download] } },
    });
    if (canReadBackups && backup) clauses.push({
      type: "backup.create", backupRecord: { is: { AND: [links.backupRecord.where, backup] } },
    });
    return clauses.length ? { OR: clauses } : null;
  }
  const commandServerSearch = ci && canReadServers
    ? (canApproveCommands
      ? [{ targets: { some: { server: { AND: [serverTeamWhere(session), { name: ci }] } } } }]
      : [{ AND: [{ requesterId: session.userId }, { targets: { some: { server: { AND: [serverTeamWhere(session), { name: ci }] } } } }] }])
    : [];
  const commandSearchWhere: WhereClause = !ci || "command".includes(needleLower)
    ? {}
    : {
      OR: [
        { id: ci },
        { title: ci },
        { workerId: ci },
        { requester: creatorCi },
        { scheduledTaskRuns: { some: { scheduledTask: { name: ci } } } },
        ...("scheduled".includes(needleLower) ? [{ scheduledTaskRuns: { some: {} } }] : []),
        ...commandServerSearch,
      ],
    };
  const downloadSearchWhere: WhereClause = !ci || "download".includes(needleLower)
    ? {}
    : { OR: [{ id: ci }, { fileName: ci }, { url: ci }, { progress: ci }, { creator: creatorCi }] };
  const syncSearchWhere: WhereClause = !ci || "sync".includes(needleLower)
    ? {}
    : { OR: [{ id: ci }, { name: ci }, { lastSyncResult: ci }, { creator: creatorCi }] };
  const backupSearchWhere: WhereClause = !ci || "backup".includes(needleLower)
    ? {}
    : { OR: [{ id: ci }, { type: ci }, { filePath: ci }, { creator: creatorCi }] };
  const deploymentSearchWhere: WhereClause = !ci || "deployment".includes(needleLower)
    ? {}
    : { OR: [{ id: ci }, { template: { name: ci } }, { creator: creatorCi }, { commandRequest: { workerId: ci } }] };

  const readJobsWhere = awaitingApproval ? null : mergeWhere(typedWhere, jobSearchWhere);
  // A visible executor represents its detail across all status passes. A detail-only
  // title, path or type search can still match the standalone detail.
  const details = detailVisibility(session, jobsWhere, readJobsWhere ?? { id: { in: [] } });
  const canReadStorage = sessionHasPermission(session, "storage:read");
  const readStorage = !awaitingApproval && canReadStorage ? untypedWhere : null;
  const readDownloadsWhere = mergeWhere(readStorage, downloadSearchWhere);
  const readSyncWhere = mergeWhere(readStorage, syncSearchWhere);
  const canReadDeployments = !session || sessionHasPermission(session, "deploy:read");
  const readCommands = !session || sessionHasPermission(session, "command:read")
    ? mergeWhere(
      mergeWhere(mergeWhere(untypedWhere, awaitingApproval ? { status: "PENDING_APPROVAL" } : {}), commandSearchWhere),
      // Listed once, as its deployment.
      canReadDeployments ? NOT_A_DEPLOYMENT_COMMAND : {},
    )
    : null;
  const canReadBackups = sessionHasPermission(session, "backup:read");
  const readBackups = !awaitingApproval && canReadBackups ? mergeWhere(typedWhere, backupSearchWhere) : null;
  const readDeployments = !session || sessionHasPermission(session, "deploy:read")
    ? mergeWhere(
      mergeWhere(
        untypedWhere,
        awaitingApproval
          ? {
              OR: [
                { commandRequest: { status: "PENDING_APPROVAL" } },
                { commandRequestId: null, status: "PENDING_APPROVAL" },
              ],
            }
          : {},
      ),
      deploymentSearchWhere,
    )
    : null;

  const [jobs, commandRows, downloads, syncJobs, backups, deployments, unfilteredCounts] = await Promise.all([
    fetchSource(jobsWhere, jobStatusWhere, readJobsWhere, readJobs),
    fetchSource("requesterId", (statuses) => rawStatusWhere(statuses, Object.values(CommandRequestStatus), false), readCommands, (where) =>
      prisma.commandRequest.findMany({ where, take: limit, orderBy: { createdAt: "desc" }, include: commandTaskInclude(session) })),
    fetchSource("createdBy", statuses => rawStatusWhere(statuses, Object.values(DownloadTaskStatus), false), readDownloadsWhere, where =>
      pageVisible(cursor => prisma.downloadTask.findMany({
        where: { ...where, ...details.download, server: serverTeamWhere(session) }, ...paging(cursor),
        include: { creator: { select: { username: true, displayName: true } }, server: { select: {
          storageNode: { select: downloadDriveSelect }, agentFileShares: { select: { node: { select: downloadDriveSelect } } },
        } } },
      }), async rows => {
        const resolved = rows.map((task) => resolveTaskDrive(task));
        const flags = await evaluateDownloadTargetsReadable(
          resolved.map((task) => ({
            targetPath: task.targetPath,
            storageNode: task.server?.storageNode ?? null,
          })),
          session,
        );
        return resolved.filter((_, i) => flags[i]);
      })),
    fetchSource("createdBy", syncStatusWhere, readSyncWhere, where =>
      pageVisible(cursor => prisma.syncJob.findMany({
        where: { AND: [where, syncVisibility(session)] }, ...paging(cursor),
        include: { creator: { select: { username: true, displayName: true } },
          syncLogs: { orderBy: [{ startedAt: "desc" }, { id: "desc" }], take: 1, select: { errorMessage: true } } },
      }), async rows => filterSyncHistory(rows.filter(await visibleSyncPaths(rows, session)), session))),
    fetchSource("createdBy", (statuses) => rawStatusWhere(statuses, KNOWN_RAW_STATUSES, true), readBackups, (where) =>
      prisma.backupRecord.findMany({ where: { ...where, ...details.backup }, ...paging(),
        include: { creator: { select: { username: true, displayName: true } } } })),
    fetchSource("createdBy", deploymentStatusWhere, readDeployments, (where) =>
      prisma.deploymentRun.findMany({ where, take: limit, orderBy: { createdAt: "desc" }, include: { creator: { select: { username: true, displayName: true } }, template: { select: { name: true } }, commandRequest: { select: { status: true, workerId: true, workerHeartbeatAt: true, updatedAt: true } } } })),
    computeUnfilteredOperationTaskCounts(session, scopedWhere, {
      canReadCommands,
      canReadStorage,
      canReadBackups,
      canReadDeployments,
    }),
  ]);
  return { jobs, commandRows, downloads, syncJobs, backups, deployments, unfilteredCounts,
    canReadCommands, canReadServers, canApproveCommands };
}
