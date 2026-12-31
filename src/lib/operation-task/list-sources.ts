import { CommandRequestStatus, DownloadTaskStatus, JobStatus, Prisma, SyncJobStatus, type Job } from "@prisma/client";
import { serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { RECENT_COMMAND_LOG_LIMIT } from "@/lib/command/visibility";
import { resolveDownloadView } from "@/lib/downloads";
import { filterSyncHistory, syncVisibility, visibleSyncPaths } from "@/lib/sync/service-crud";
import { prisma } from "@/lib/db";
import { jobVisibilityWhere } from "@/lib/job/visibility";
import {
  detailVisibility, jobListDetailSelection, jobDetailStatusConditions, jobSearch, jobStatusOverrides,
  visibleDownloadLinks, type SourceLinks,
} from "./detail-visibility";
import {
  commandJobsLeftToTheirCommand,
  computeUnfilteredOperationTaskCounts, commandReceiptFilter,
  deploymentStatusWhere,
  FOLDABLE_COMPLETED_JOB_TYPES,
  KNOWN_RAW_STATUSES,
  mapOperationStatus,
  NOT_A_DEPLOYMENT_COMMAND,
  operationTaskOwnerWhere,
  rawStatusWhere,
  type WhereClause,
} from "./counts";
import type { OperationTaskListFilters, OperationTaskListOptions, OperationTaskStatus } from "./dto";
import { searchTerms } from "./search-terms";
import type { TFn } from "@/lib/i18n/core";

export type JobTaskRow = Omit<Job, "status"> & {
  status: string;
  foldedCount?: number;
  sourceLinks?: SourceLinks;
  creator?: { username: string; displayName: string | null } | null;
  _count?: { events: number };
};
// Output columns are deliberately NOT selected here: stdout/stderr are capped
// at 256 KB each by the command output limit, and a page of 200 requests used
// to drag ~200 MB out of Postgres for a three-line preview. The bounded tails
// are fetched separately by `fetchTargetOutputTails`.
const commandTargetSelect = {
  id: true, status: true, exitCode: true, finishedAt: true, fallbackReason: true, outcomeUnknown: true,
  server: { select: { id: true, name: true, teamId: true } },
} satisfies Prisma.CommandTargetSelect;
function commandTaskInclude(session: TeamSession) {
  return {
    requester: { select: { username: true, displayName: true } },
    // All of them, without their output: the row says how many succeeded and names the ones that did not.
    targets: { where: { server: serverTeamWhere(session) }, orderBy: [{ dispatchOrder: "asc" }, { id: "asc" }], select: commandTargetSelect },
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

function sourceSearch(options: OperationTaskListOptions, session: TeamSession, t: TFn) {
  const canReadServers = !session || sessionHasPermission(session, "server:read");
  const canApproveCommands = !session || sessionHasPermission(session, "command:approve");
  const needle = options.q?.trim() || null;
  const terms = needle ? searchTerms(needle, t) : null;
  const ci = needle ? { contains: needle, mode: "insensitive" as const } : null;
  const creatorCi = ci ? { OR: [{ username: ci }, { displayName: ci }] } : null;
  const commandServerSearch = ci && canReadServers
    ? (canApproveCommands
      ? [{ targets: { some: { server: { AND: [serverTeamWhere(session), { name: ci }] } } } }]
      : [{ AND: [{ requesterId: session.userId }, { targets: { some: { server: { AND: [serverTeamWhere(session), { name: ci }] } } } }] }])
    : [];
  const commandSearchWhere: WhereClause = !ci || terms?.names("command")
    ? {}
    : {
      OR: [
        { id: ci },
        { title: ci },
        ...(terms?.titlePrefixes ?? []).map((prefix) => ({ title: { startsWith: prefix } })),
        { requester: creatorCi },
        // The token it came through, as its row names it (readCommandApiToken).
        { policyEvidence: { path: ["apiToken", "name"], string_contains: needle!, mode: "insensitive" as const } },
        { scheduledTaskRuns: { some: { scheduledTask: { name: ci } } } },
        ...(terms?.names("scheduled") ? [{ scheduledTaskRuns: { some: {} } }] : []),
        ...commandServerSearch,
      ],
    };
  const errors = ci ? [{ errorMessage: ci },
    ...(terms?.messageCodes ?? []).map(code => ({ errorMessage: { contains: JSON.stringify(code) } }))] : [];
  const downloadSearchWhere: WhereClause = !ci || terms?.names("download")
    ? {}
    : { OR: [{ id: ci }, { fileName: ci }, { progress: ci }, { creator: creatorCi }, ...errors,
        ...(terms?.messageCodes ?? []).map(code => ({ progress: { contains: JSON.stringify(code) } }))] };
  const syncSearchWhere: WhereClause = !ci || terms?.names("sync")
    ? {}
    : { OR: [{ id: ci }, { name: ci }, { lastSyncResult: ci }, { creator: creatorCi }] };
  const backupSearchWhere: WhereClause = !ci || terms?.names("backup")
    ? {}
    : { OR: [{ id: ci }, { type: ci }, { type: { in: terms?.backupTypes ?? [] } }, { creator: creatorCi }, ...errors] };
  const deploymentSearchWhere: WhereClause = !ci || terms?.names("deployment")
    ? {}
    : { OR: [{ id: ci }, { template: { name: ci } }, { creator: creatorCi }] };
  const jobSearchWhere = options.awaitingApproval ? null : jobSearch(needle, terms);
  return {
    canReadServers, canApproveCommands, commandSearchWhere, downloadSearchWhere, syncSearchWhere,
    backupSearchWhere, deploymentSearchWhere, jobSearchWhere,
  };
}

export async function readOperationTaskSources(options: OperationTaskListOptions, session: TeamSession, limit: number, t: TFn) {
  const jobsWhere = jobVisibilityWhere(session);
  const scopedWhere = operationTaskOwnerWhere(session);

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
  // Only commands record where they came from, and a deployment is filed as one: with a source chosen, the other
  // kinds cannot match it.
  const origin = options.origin ?? null;
  const { apiTokenId } = options;
  const originless = origin || apiTokenId ? null : {};
  // ACLs and folding can discard a whole source page. Continue in the same
  // stable database order until this source has enough distinct visible rows.
  async function pageVisible<T extends { id: string }, U>(
    read: (cursor?: string) => Promise<T[]>,
    filter: (rows: T[]) => Promise<U[]>,
  ) {
    const result: U[] = [];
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
  const links = jobListDetailSelection(session, scopedWhere("createdBy"));
  async function readJobs(where: WhereClause, statuses: ReadonlySet<OperationTaskStatus> | null) {
    const visible = new Map<string, JobTaskRow>();
    let cursor: string | undefined;
    do {
      const rows = await prisma.job.findMany({ where, ...paging(cursor),
        include: { ...links, creator: { select: { username: true, displayName: true } }, _count: { select: { events: true } } } });
      const overrides = await jobStatusOverrides(rows, session);
      for (const job of rows) {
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
  const {
    canReadServers, canApproveCommands, commandSearchWhere, downloadSearchWhere, syncSearchWhere,
    backupSearchWhere, deploymentSearchWhere, jobSearchWhere,
  } = sourceSearch(options, session, t);
  const canReadCommands = !session || sessionHasPermission(session, "command:read");
  const mergeWhere = (base: WhereClause | null, extra: WhereClause | null): WhereClause | null => {
    if (base === null || extra === null) return null;
    const parts = [base, extra].filter((part) => Object.keys(part).length > 0);
    if (parts.length === 0) return {};
    return parts.length === 1 ? parts[0]! : { AND: parts };
  };
  const awaitingApproval = Boolean(options.awaitingApproval);

  // The path ACL can still deny a linked outcome, so include the job's own
  // bucket before take and let readJobs page past rejected candidates.
  function jobStatusWhere(statuses: ReadonlySet<OperationTaskStatus>) {
    const own = rawStatusWhere(statuses, Object.values(JobStatus), false);
    const clauses = jobDetailStatusConditions(session, links, values =>
      rawStatusWhere(statuses, values ?? KNOWN_RAW_STATUSES, values === null));
    if (own) clauses.unshift(own);
    return clauses.length ? { OR: clauses } : null;
  }

  const readJobsWhere = awaitingApproval ? null : mergeWhere(mergeWhere(typedWhere, jobSearchWhere), originless);
  // A visible executor represents its detail across all status passes. A detail-only
  // title, path or type search can still match the standalone detail.
  const details = detailVisibility(session, jobsWhere, readJobsWhere ?? { id: { in: [] } });
  const canReadStorage = sessionHasPermission(session, "storage:read");
  const readStorage = !awaitingApproval && canReadStorage ? mergeWhere(untypedWhere, originless) : null;
  const readDownloadsWhere = mergeWhere(readStorage, downloadSearchWhere);
  const readSyncWhere = mergeWhere(readStorage, syncSearchWhere);
  const canReadDeployments = !session || sessionHasPermission(session, "deploy:read");
  const readCommands = canReadCommands
    ? mergeWhere(
      mergeWhere(mergeWhere(untypedWhere, { ...(awaitingApproval && { status: "PENDING_APPROVAL" }), ...commandReceiptFilter(origin, apiTokenId) }), commandSearchWhere),
      // Listed once, as its deployment.
      canReadDeployments && !apiTokenId ? NOT_A_DEPLOYMENT_COMMAND : {},
    )
    : null;
  const canReadBackups = sessionHasPermission(session, "backup:read");
  const readBackups = !awaitingApproval && canReadBackups ? mergeWhere(mergeWhere(typedWhere, backupSearchWhere), originless) : null;
  const readDeployments = !apiTokenId && canReadDeployments && (!origin || origin === "DEPLOYMENT")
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
    // Listed once, as its command.
    fetchSource({ AND: [jobsWhere, commandJobsLeftToTheirCommand(session)] }, jobStatusWhere, readJobsWhere, readJobs),
    fetchSource("requesterId", (statuses) => rawStatusWhere(statuses, Object.values(CommandRequestStatus), false), readCommands, (where) =>
      prisma.commandRequest.findMany({ where, take: limit, orderBy: { createdAt: "desc" }, include: commandTaskInclude(session) })),
    fetchSource("createdBy", statuses => rawStatusWhere(statuses, Object.values(DownloadTaskStatus), false), readDownloadsWhere, where =>
      pageVisible(cursor => prisma.downloadTask.findMany({
        where: { ...where, ...details.download, server: serverTeamWhere(session) }, ...paging(cursor),
        select: { ...links.downloadTask.select, fileName: true, createdAt: true,
          creator: { select: { username: true, displayName: true } } },
      }), async rows => {
        const resolved = rows.map(resolveDownloadView);
        const sources = await visibleDownloadLinks(resolved.map(downloadTask => ({
          downloadTask, targetPath: downloadTask.targetPath, storageNode: downloadTask.server?.storageNode ?? null,
        })), session);
        return resolved.flatMap((task, index) => sources[index] ? [{ ...task, sourceLinks: sources[index] }] : []);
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
      origin, apiTokenId,
      canReadCommands,
      canReadStorage,
      canReadBackups,
      canReadDeployments,
    }),
  ]);
  return { jobs, commandRows, downloads, syncJobs, backups, deployments, unfilteredCounts,
    canReadCommands, canReadServers, canApproveCommands };
}
