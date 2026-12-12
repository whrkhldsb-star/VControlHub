import { CommandRequestStatus, type Prisma } from "@prisma/client";

import { serverTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { selectedDownloadDrive } from "@/lib/downloads/destination";
import { taskTargetRelativePath } from "@/lib/downloads/route-helpers";
import { getStorageAccessCapabilities, getStorageAccessCapabilityKey } from "@/lib/storage/access-control";
import { syncVisibility, visibleSyncPaths } from "@/lib/sync/service-crud";
import { detailVisibility } from "./detail-visibility";
import type { OperationTaskCounts, OperationTaskStatus } from "./dto";
import type { OperationTaskSessionScope } from "./service";

// Both the list and its unfiltered counts must use the same status buckets and folding rules.
export const FOLDABLE_COMPLETED_JOB_TYPES = new Set(["alert.evaluate"]);

/**
 * A deployment is one task, not two. Its command request is how it runs, and listing both showed every deployment
 * twice and counted it twice (two "running", two "awaiting approval"). For a reader who sees deployments the
 * command is left to its deployment row, which carries the request for output and cancellation. A reader without
 * deploy:read keeps the command row: it is the only one they have. A rollback's command stays listed too, since
 * rollback attempts have no row of their own here.
 */
export const NOT_A_DEPLOYMENT_COMMAND: Prisma.CommandRequestWhereInput = { deploymentRuns: { none: {} } };

const RAW_STATUS_GROUPS: Array<[OperationTaskStatus, readonly string[]]> = [
  ["running", ["RUNNING", "PRUNING", "CANCELLING", "ACTIVE", "IN_PROGRESS", "APPROVED"]],
  ["completed", ["COMPLETED", "IDLE"]],
  // SyncJob ERROR is a failed run (it used to fall through to "pending").
  ["failed", ["FAILED", "REJECTED", "EXPIRED", "ERROR"]],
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
  session: OperationTaskSessionScope,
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

export async function computeUnfilteredOperationTaskCounts(
  session: OperationTaskSessionScope,
  scopedWhere: (ownerField: string) => Record<string, unknown>,
  permissions: {
    canReadCommands: boolean;
    canReadStorage: boolean;
    canReadBackups: boolean;
    canReadDeployments: boolean;
  },
): Promise<OperationTaskCounts | null> {
  // Unit tests with minimal Prisma mocks may omit `groupBy`/`count`; returning
  // null lets the caller fall back gracefully to counting hydrated `tasks`.
  if (
    typeof prisma.job?.groupBy !== "function" ||
    typeof prisma.commandRequest?.groupBy !== "function" ||
    typeof prisma.deploymentRun?.count !== "function"
  ) {
    return null;
  }

  const counts: OperationTaskCounts = { all: 0, running: 0, awaitingApproval: 0, failed: 0 };
  const addBucket = (rawStatus: string, count: number) => {
    if (count <= 0) return;
    counts.all += count;
    const mapped = mapOperationStatus(rawStatus);
    if (mapped === "running") counts.running += count;
    else if (mapped === "failed") counts.failed += count;
  };

  const jobOwnerWhere = scopedWhere("createdBy");
  const details = detailVisibility(session, jobOwnerWhere);
  const commandOwnerWhere = scopedWhere("requesterId");
  const backupOwnerWhere = { ...scopedWhere("createdBy"), ...details.backup };
  const deployOwnerWhere = scopedWhere("createdBy");
  const downloadOwnerWhere = {
    ...details.download,
    AND: [scopedWhere("createdBy"), { server: serverTeamWhere(session) }],
  };
  const syncOwnerWhere = {
    AND: [scopedWhere("createdBy"), syncVisibility(session)],
  };

  const countJobs = async () => {
    const groups = await prisma.job.groupBy({
      by: ["status", "type"],
      where: { AND: [jobOwnerWhere, { type: { not: "archive-extraction-intent" } }] },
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
  };

  const countCommands = async () => {
    if (!permissions.canReadCommands) return;
    const groups = await prisma.commandRequest.groupBy({
      by: ["status"],
      // Counted once, as its deployment (see NOT_A_DEPLOYMENT_COMMAND).
      where: permissions.canReadDeployments ? { AND: [commandOwnerWhere, NOT_A_DEPLOYMENT_COMMAND] } : commandOwnerWhere,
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
    if (!permissions.canReadBackups || typeof prisma.backupRecord?.groupBy !== "function") return;
    const groups = await prisma.backupRecord.groupBy({
      by: ["status"],
      where: backupOwnerWhere,
      _count: { _all: true },
    });
    for (const row of groups) {
      addBucket(row.status, row._count._all);
    }
  };

  const countDeployments = async () => {
    if (!permissions.canReadDeployments) return;
    const runningWhere = deploymentStatusWhere(new Set<OperationTaskStatus>(["running"]));
    const failedWhere = deploymentStatusWhere(new Set<OperationTaskStatus>(["failed"]));
    const [allCount, runningCount, failedCount, awaitingCount] = await Promise.all([
      prisma.deploymentRun.count({ where: deployOwnerWhere }),
      runningWhere ? prisma.deploymentRun.count({ where: { AND: [deployOwnerWhere, runningWhere] } }) : Promise.resolve(0),
      failedWhere ? prisma.deploymentRun.count({ where: { AND: [deployOwnerWhere, failedWhere] } }) : Promise.resolve(0),
      prisma.deploymentRun.count({
        where: {
          AND: [
            deployOwnerWhere,
            {
              OR: [
                { commandRequest: { status: "PENDING_APPROVAL" } },
                { commandRequestId: null, status: "PENDING_APPROVAL" },
              ],
            },
          ],
        },
      }),
    ]);
    counts.all += allCount;
    counts.running += runningCount;
    counts.failed += failedCount;
    counts.awaitingApproval += awaitingCount;
  };

  const GROUP_PAGE_SIZE = 1_000;

  const countDownloads = async () => {
    if (!permissions.canReadStorage || typeof prisma.downloadTask?.groupBy !== "function") return;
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
        where: downloadOwnerWhere,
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
  };

  const countSyncs = async () => {
    if (!permissions.canReadStorage || typeof prisma.syncJob?.groupBy !== "function") return;
    let skip = 0;
    while (true) {
      const groups = await prisma.syncJob.groupBy({
        by: ["sourceServerId", "targetServerId", "sourcePath", "targetPath", "status"],
        where: syncOwnerWhere,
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
    countDownloads(),
    countSyncs(),
  ]);

  return counts;
}
