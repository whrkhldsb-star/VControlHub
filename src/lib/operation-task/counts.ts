import { CommandRequestStatus, type Prisma } from "@prisma/client";

import { sessionHasPermission } from "@/lib/auth/authorization";
import { activeCustomerTeamWhere, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { COMMAND_EXECUTION_JOB_TYPE } from "@/lib/command/execution-queue";
import { prisma } from "@/lib/db";
import { jobVisibilityWhere } from "@/lib/job/visibility";
import { evaluateDownloadTargetsReadable, selectedDownloadDrive } from "@/lib/downloads";
import { syncVisibility, visibleSyncPaths } from "@/lib/sync/service-crud";
import {
  detailVisibility, jobDetailSelection, jobDetailStatusConditions, jobStatusOverrides,
} from "./detail-visibility";
import type { CommandOriginFilter } from "@/lib/command/filed-through";
import type { OperationTaskCounts, OperationTaskStatus } from "./dto";
import type { OperationTaskSessionScope } from "./service";

// Both the list and its unfiltered counts must use the same status buckets and folding rules.
export const FOLDABLE_COMPLETED_JOB_TYPES = new Set(["alert.evaluate", "services.watch"]);

/**
 * A deployment is one task, not two. Its command request is how it runs, and listing both showed every deployment
 * twice and counted it twice (two "running", two "awaiting approval"). For a reader who sees deployments the
 * command is left to its deployment row, which carries the request for output and cancellation. A reader without
 * deploy:read keeps the command row: it is the only one they have. A rollback's command stays listed too, since
 * rollback attempts have no row of their own here.
 */
export const NOT_A_DEPLOYMENT_COMMAND: Prisma.CommandRequestWhereInput = { deploymentRuns: { none: {} } };

/**
 * A command is one task too. The job that executes a request is how it runs: listed beside it, every command showed
 * twice, once as "Execute command <id>" without servers or link, and counted twice. For a reader who sees commands
 * the job is left to its command's row, which shows the same status, executor and last heartbeat. A reader without
 * command:read keeps the job row: it is the only one they have. A job whose request retention removed goes with it.
 */
export function commandJobsLeftToTheirCommand(session: TeamSession): Prisma.JobWhereInput {
  return !session || sessionHasPermission(session, "command:read") ? { type: { not: COMMAND_EXECUTION_JOB_TYPE } } : {};
}

const RAW_STATUS_GROUPS: Array<[OperationTaskStatus, readonly string[]]> = [
  ["running", ["RUNNING", "PRUNING", "CANCELLING", "ACTIVE", "IN_PROGRESS", "APPROVED"]],
  ["completed", ["COMPLETED", "IDLE"]],
  // SyncJob ERROR is a failed run (it used to fall through to "pending").
  ["failed", ["FAILED", "EXPIRED", "ERROR"]],
  // A request its reviewer turned down never ran: nothing failed and nothing waits on an operator.
  ["rejected", ["REJECTED"]],
  ["cancelled", ["CANCELLED", "DISABLED", "VOIDED"]],
  ["paused", ["PAUSED"]],
];
/** Every raw status with an explicit mapping; anything else is "pending". */
export const KNOWN_RAW_STATUSES = RAW_STATUS_GROUPS.flatMap(([, raw]) => raw);

export function mapOperationStatus(status: string): OperationTaskStatus {
  for (const [mapped, raw] of RAW_STATUS_GROUPS) if (raw.includes(status)) return mapped;
  return "pending";
}

export type WhereClause = Record<string, unknown>;

/**
 * The inverse of {@link mapOperationStatus} for one source's `status` column,
 * so the requested statuses are filtered in the database before `take`.
 * Enum columns list their values; free-text columns are open-ended, where
 * "pending" also means "any value without an explicit mapping". Returns null
 * when no row of this source can match.
 */
export function rawStatusWhere(
  statuses: ReadonlySet<OperationTaskStatus>,
  candidates: readonly string[],
  openEnded: boolean,
  field = "status",
): WhereClause | null {
  const included = candidates.filter((value) => statuses.has(mapOperationStatus(value)));
  const clauses: WhereClause[] = included.length ? [{ [field]: { in: included } }] : [];
  if (openEnded && statuses.has("pending")) clauses.push({ [field]: { notIn: KNOWN_RAW_STATUSES } });
  if (clauses.length === 0) return null;
  return clauses.length === 1 ? clauses[0]! : { OR: clauses };
}

/** Whose tasks a reader sees: the customer's with team:manage, otherwise only the reader's own. */
export function operationTaskOwnerWhere(session: TeamSession): (ownerField: string) => WhereClause {
  const teamScope = activeCustomerTeamWhere(session);
  if (sessionHasPermission(session, "team:manage")) return () => teamScope;
  return (ownerField) => ({ AND: [teamScope, { [ownerField]: session.userId }] });
}

/**
 * Each source's rows a reader sees, before any status. The task centre's counts and the dashboard's failure check
 * read these same rows, so they cannot disagree about which tasks exist or which of them a job stands for.
 */
export function visibleSourceWhere(session: TeamSession, scopedWhere: (ownerField: string) => WhereClause, canReadDeployments: boolean) {
  const owner = scopedWhere("createdBy");
  const jobs = jobVisibilityWhere(session);
  const details = detailVisibility(session, jobs);
  const commands = scopedWhere("requesterId");
  return {
    owner,
    jobs: { AND: [jobs, { type: { not: "archive-extraction-intent" } }, commandJobsLeftToTheirCommand(session)] },
    jobLinks: jobDetailSelection(session, owner),
    // Counted once, as its deployment (see NOT_A_DEPLOYMENT_COMMAND).
    commands: canReadDeployments ? { AND: [commands, NOT_A_DEPLOYMENT_COMMAND] } : commands,
    backups: { ...owner, ...details.backup },
    downloads: { ...details.download, AND: [owner, { server: serverTeamWhere(session) }] },
    syncs: { AND: [owner, syncVisibility(session)] },
  };
}

/** Jobs whose shown outcome may not be their own status: a readable detail decides it. */
export function jobOutcomeDifferences(session: TeamSession, links: ReturnType<typeof jobDetailSelection>) {
  return jobDetailStatusConditions(session, links, "differences");
}

/** resolveDeploymentOperationStatus, inverted: a linked command's status wins. */
export function deploymentStatusWhere(statuses: ReadonlySet<OperationTaskStatus>): WhereClause | null {
  const commandStatuses = Object.values(CommandRequestStatus).filter((value) =>
    value === "PENDING_APPROVAL" ? statuses.has("pending") : statuses.has(mapOperationStatus(value)),
  );
  const ownStatus = rawStatusWhere(statuses, KNOWN_RAW_STATUSES, true);
  const clauses: WhereClause[] = [];
  if (ownStatus) clauses.push({ commandRequestId: null, ...ownStatus });
  if (commandStatuses.length) clauses.push({ commandRequest: { status: { in: commandStatuses } } });
  return clauses.length ? { OR: clauses } : null;
}

const GROUP_PAGE_SIZE = 1_000;

async function countVisibleDownloads(
  session: OperationTaskSessionScope,
  where: ReturnType<typeof visibleSourceWhere>["downloads"],
  addBucket: (rawStatus: string, count: number) => void,
) {
  let skip = 0;
  const serverById = new Map<
    string,
    {
      id: string;
      storageNode: { id: string; basePath: string } | null;
      agentFileShares: Array<{ node: { id: string; basePath: string } }>;
    }
  >();
  while (true) {
    const groups = await prisma.downloadTask.groupBy({
      by: ["serverId", "agentStorageNodeId", "directStorageNodeId", "targetPath", "status"],
      where,
      _count: { _all: true },
      orderBy: [
        { serverId: "asc" },
        { agentStorageNodeId: "asc" },
        { directStorageNodeId: "asc" },
        { targetPath: "asc" },
        { status: "asc" },
      ],
      skip,
      take: GROUP_PAGE_SIZE,
    });
    if (groups.length === 0) break;
    const missingServerIds = [...new Set(groups.map((g) => g.serverId).filter((id) => !serverById.has(id)))];
    if (missingServerIds.length > 0) {
      const servers = await prisma.server.findMany({
        where: { id: { in: missingServerIds }, AND: serverTeamWhere(session) },
        select: {
          id: true,
          storageNode: { select: { id: true, basePath: true } },
          agentFileShares: { select: { node: { select: { id: true, basePath: true } } } },
        },
      });
      for (const s of servers) serverById.set(s.id, s);
    }
    const resolvedItems = groups.map((group) => {
      const server = serverById.get(group.serverId);
      const drive = server
        ? selectedDownloadDrive(server, group.agentStorageNodeId, group.directStorageNodeId)
        : null;
      return { targetPath: group.targetPath, storageNode: drive };
    });
    const readable = await evaluateDownloadTargetsReadable(resolvedItems, session);
    for (let i = 0; i < groups.length; i++) {
      if (!readable[i]) continue;
      addBucket(groups[i]!.status, groups[i]!._count._all);
    }
    if (groups.length < GROUP_PAGE_SIZE) break;
    skip += groups.length;
  }
}

/** The submission receipt outlives token renames and revocation, including on commands filed by deployments. */
export function commandReceiptFilter(origin?: CommandOriginFilter | null, apiTokenId?: string): Prisma.CommandRequestWhereInput {
  return {
    ...(origin && { origin }),
    ...(apiTokenId && { policyEvidence: { path: ["apiToken", "id"], equals: apiTokenId } }),
  };
}

export async function computeUnfilteredOperationTaskCounts(
  session: OperationTaskSessionScope,
  scopedWhere: (ownerField: string) => Record<string, unknown>,
  permissions: {
    /** A chosen source: only commands of that origin are counted, and deployments when it is DEPLOYMENT. */
    origin?: CommandOriginFilter | null;
    apiTokenId?: string;
    canReadCommands: boolean;
    canReadStorage: boolean;
    canReadBackups: boolean;
    canReadDeployments: boolean;
  },
): Promise<OperationTaskCounts> {
  const counts: OperationTaskCounts = { all: 0, running: 0, awaitingApproval: 0, failed: 0, rejected: 0 };
  const addBucket = (rawStatus: string, count: number) => {
    if (count <= 0) return;
    counts.all += count;
    const mapped = mapOperationStatus(rawStatus);
    if (mapped === "running") counts.running += count;
    else if (mapped === "failed") counts.failed += count;
    else if (mapped === "rejected") counts.rejected += count;
  };

  const scopes = visibleSourceWhere(session, scopedWhere, permissions.canReadDeployments && !permissions.apiTokenId);
  const { origin, apiTokenId } = permissions;
  const commandsOnly = Boolean(origin || apiTokenId);

  const countJobs = async () => {
    if (commandsOnly) return;
    // Most jobs can stay in the grouped query. Only differing linked statuses
    // need the same per-reader decision (including path grants) as the list.
    const links = scopes.jobLinks;
    const differences = jobOutcomeDifferences(session, links);
    const groups = await prisma.job.groupBy({
      by: ["status", "type"],
      where: { ...scopes.jobs, NOT: { OR: differences } },
      _count: { _all: true },
    });
    const foldedTypes = new Set<string>();
    for (const row of groups) {
      const n = row._count._all;
      if (n <= 0) continue;
      if (row.status === "COMPLETED" && FOLDABLE_COMPLETED_JOB_TYPES.has(row.type)) {
        if (!foldedTypes.has(row.type)) {
          foldedTypes.add(row.type);
          counts.all += 1;
        }
        continue;
      }
      addBucket(row.status, n);
    }
    // Inside AND, Prisma reads an empty OR as no condition at all: a reader of no detail has nothing to recount.
    if (!differences.length) return;
    for (let after: string | undefined; ;) {
      const rows = await prisma.job.findMany({
        where: { AND: [scopes.jobs, { OR: differences }], ...(after && { id: { gt: after } }) },
        select: { id: true, type: true, status: true, ...links },
        orderBy: { id: "asc" }, take: GROUP_PAGE_SIZE,
      });
      const overrides = await jobStatusOverrides(rows, session);
      for (const row of rows) addBucket(overrides.get(row.id)?.status ?? row.status, 1);
      if (rows.length < GROUP_PAGE_SIZE) break;
      after = rows.at(-1)!.id;
    }
  };

  const countCommands = async () => {
    if (!permissions.canReadCommands) return;
    const groups = await prisma.commandRequest.groupBy({
      by: ["status"],
      where: commandsOnly ? { AND: [scopes.commands, commandReceiptFilter(origin, apiTokenId)] } : scopes.commands,
      _count: { _all: true },
    });
    for (const row of groups) {
      addBucket(row.status, row._count._all);
      if (row.status === "PENDING_APPROVAL") {
        counts.awaitingApproval += row._count._all;
      }
    }
  };

  const countBackups = async () => {
    if (commandsOnly || !permissions.canReadBackups) return;
    const groups = await prisma.backupRecord.groupBy({
      by: ["status"],
      where: scopes.backups,
      _count: { _all: true },
    });
    for (const row of groups) {
      addBucket(row.status, row._count._all);
    }
  };

  const countDeployments = async () => {
    if (apiTokenId || !permissions.canReadDeployments || (origin && origin !== "DEPLOYMENT")) return;
    const runningWhere = deploymentStatusWhere(new Set<OperationTaskStatus>(["running"]));
    const failedWhere = deploymentStatusWhere(new Set<OperationTaskStatus>(["failed"]));
    const rejectedWhere = deploymentStatusWhere(new Set<OperationTaskStatus>(["rejected"]));
    const [allCount, runningCount, failedCount, awaitingCount, rejectedCount] = await Promise.all([
      prisma.deploymentRun.count({ where: scopes.owner }),
      runningWhere ? prisma.deploymentRun.count({ where: { AND: [scopes.owner, runningWhere] } }) : Promise.resolve(0),
      failedWhere ? prisma.deploymentRun.count({ where: { AND: [scopes.owner, failedWhere] } }) : Promise.resolve(0),
      prisma.deploymentRun.count({
        where: {
          AND: [
            scopes.owner,
            {
              OR: [
                { commandRequest: { status: "PENDING_APPROVAL" } },
                { commandRequestId: null, status: "PENDING_APPROVAL" },
              ],
            },
          ],
        },
      }),
      rejectedWhere ? prisma.deploymentRun.count({ where: { AND: [scopes.owner, rejectedWhere] } }) : Promise.resolve(0),
    ]);
    counts.all += allCount;
    counts.running += runningCount;
    counts.failed += failedCount;
    counts.awaitingApproval += awaitingCount;
    counts.rejected += rejectedCount;
  };

  const countSyncs = async () => {
    if (commandsOnly || !permissions.canReadStorage) return;
    let skip = 0;
    while (true) {
      const groups = await prisma.syncJob.groupBy({
        by: ["sourceServerId", "targetServerId", "sourcePath", "targetPath", "status"],
        where: scopes.syncs,
        _count: { _all: true },
        orderBy: [
          { sourceServerId: "asc" },
          { targetServerId: "asc" },
          { sourcePath: "asc" },
          { targetPath: "asc" },
          { status: "asc" },
        ],
        skip,
        take: GROUP_PAGE_SIZE,
      });
      if (groups.length === 0) break;
      const isVisible = await visibleSyncPaths(groups, session);
      for (const group of groups) {
        if (!isVisible(group)) continue;
        const n = group._count._all;
        if (n <= 0) continue;
        counts.all += n;
        // IDLE is either pending or completed (never running/failed/awaitingApproval).
        if (group.status === "IDLE") continue;
        const mapped = mapOperationStatus(group.status);
        if (mapped === "running") counts.running += n;
        else if (mapped === "failed") counts.failed += n;
      }
      if (groups.length < GROUP_PAGE_SIZE) break;
      skip += groups.length;
    }
  };

  await Promise.all([
    countJobs(),
    countCommands(),
    countBackups(),
    countDeployments(),
    !commandsOnly && permissions.canReadStorage ? countVisibleDownloads(session, scopes.downloads, addBucket) : undefined,
    countSyncs(),
  ]);

  return counts;
}
