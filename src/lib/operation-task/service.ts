import { taskTargetRelativePath } from "@/lib/downloads/route-helpers";
import { CommandRequestStatus, DownloadTaskStatus, JobStatus, Prisma, SyncJobStatus, type Job } from "@prisma/client";

import { playbookTeamWhere, serverTeamWhere, teamWhere } from "@/lib/auth/team-scope";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { mayCancelCommandRequest } from "@/lib/command/review-scope";
import { isCommandDerivedTitle } from "@/lib/audit/command-title";
import { canReadCommandBody, RECENT_COMMAND_LOG_LIMIT, resolveCommandBodyOwners, withVisibleCommandLogs } from "@/lib/command/visibility";
import { fetchTargetOutputTails, type OutputTail } from "@/lib/command/target-output";
import { maskCommandOutput } from "@/lib/command/output-masker";
import { downloadDriveSelect, resolveTaskDrive, selectedDownloadDrive } from "@/lib/downloads/destination";
import { getStorageAccessCapabilities, getStorageAccessCapabilityKey } from "@/lib/storage/access-control";
import { filterSyncHistory, syncVisibility, visibleSyncPaths } from "@/lib/sync/service-crud";
import { actorName } from "@/lib/ticket/timeline";
import { prisma } from "@/lib/db";
import { getOperationTaskListLimit } from "@/lib/runtime-settings/service";
import { serviceT } from "@/lib/i18n/service-locale";
import { getServerLocale } from "@/lib/i18n/server-locale-cookie";
import { localizeStoredSentence, localizeStoredText } from "@/lib/i18n/stored-sentences";
import { getJobTypeLabel } from "@/lib/i18n/domain-labels";
import { commandRequestHref, deploymentRunHref } from "@/lib/ui/deep-links";

// TR-039: pure DTO types live in ./dto so client code can reach them
// without pulling the whole server-only service module. We import them
// for in-file use AND re-export them so every existing call site
// 'from "@/lib/operation-task/service"' keeps working.
import type {
  OperationTask,
  OperationTaskCounts,
  OperationTaskFailureSummary,
  OperationTaskListFilters,
  OperationTaskListOptions,
  OperationTaskListResult,
  OperationTaskListSort,
  OperationTaskSource,
  OperationTaskSourceSummary,
  OperationTaskStatus,
} from "./dto";

export type { OperationTaskCounts, OperationTaskListOptions, OperationTaskListResult, OperationTaskStatus };

type JobTaskRow = Job & {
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
function commandTaskInclude(session: OperationTaskSessionScope) {
  return {
    requester: { select: { username: true, displayName: true } },
    targets: { where: { server: serverTeamWhere(session) }, take: 2, orderBy: { finishedAt: "desc" }, select: commandTargetSelect },
    executionLogs: { take: RECENT_COMMAND_LOG_LIMIT, orderBy: { createdAt: "desc" }, select: { serverId: true, summary: true } },
    scheduledTaskRuns: { take: 1, select: { scheduledTask: { select: { name: true } } } },
  } satisfies Prisma.CommandRequestInclude;
}
type CommandTaskRow = Prisma.CommandRequestGetPayload<{ include: ReturnType<typeof commandTaskInclude> }>;
type SyncJobTaskRow = Prisma.SyncJobGetPayload<{ include: { creator: { select: { username: true; displayName: true } } } }>;
type BackupTaskRow = Prisma.BackupRecordGetPayload<{ include: { creator: { select: { username: true; displayName: true } } } }>;
type DeploymentTaskRow = Prisma.DeploymentRunGetPayload<{ include: { creator: { select: { username: true; displayName: true } }; template: { select: { name: true } }; commandRequest: { select: { status: true; workerId: true; workerHeartbeatAt: true; updatedAt: true } } } }>;

/**
 * A deployment is one task, not two. Its command request is how it runs, and listing both showed every deployment
 * twice and counted it twice (two "running", two "awaiting approval"). For a reader who sees deployments the
 * command is left to its deployment row, which carries the request for output and cancellation. A reader without
 * deploy:read keeps the command row: it is the only one they have. A rollback's command stays listed too, since
 * rollback attempts have no row of their own here.
 */
const NOT_A_DEPLOYMENT_COMMAND: Prisma.CommandRequestWhereInput = { deploymentRuns: { none: {} } };

function toIso(value: Date | string | null | undefined) {
  return value ? new Date(value).toISOString() : new Date(0).toISOString();
}

const RAW_STATUS_GROUPS: Array<[OperationTaskStatus, readonly string[]]> = [
  ["running", ["RUNNING", "PRUNING", "CANCELLING", "ACTIVE", "IN_PROGRESS", "APPROVED"]],
  ["completed", ["COMPLETED", "IDLE"]],
  // SyncJob ERROR is a failed run (it used to fall through to "pending").
  ["failed", ["FAILED", "REJECTED", "EXPIRED", "ERROR"]],
  ["cancelled", ["CANCELLED", "DISABLED"]],
  ["paused", ["PAUSED"]],
];
/** Every raw status with an explicit mapping; anything else is "pending". */
const KNOWN_RAW_STATUSES = RAW_STATUS_GROUPS.flatMap(([, raw]) => raw);

export function mapOperationStatus(status: string): OperationTaskStatus {
  for (const [mapped, raw] of RAW_STATUS_GROUPS) if (raw.includes(status)) return mapped;
  return "pending";
}

type WhereClause = Record<string, unknown>;

/**
 * The inverse of {@link mapOperationStatus} for one source's `status` column,
 * so the requested statuses are filtered in the database before `take`.
 * Enum columns list their values; free-text columns are open-ended, where
 * "pending" also means "any value without an explicit mapping". Returns null
 * when no row of this source can match.
 */
function rawStatusWhere(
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

/** syncJobOperationStatus, inverted: IDLE is "pending" until the first run. */
function syncStatusWhere(statuses: ReadonlySet<OperationTaskStatus>): WhereClause | null {
  const clauses: WhereClause[] = [];
  const nonIdle = Object.values(SyncJobStatus).filter((value) => value !== "IDLE" && statuses.has(mapOperationStatus(value)));
  if (nonIdle.length) clauses.push({ status: { in: nonIdle } });
  if (statuses.has("pending")) clauses.push({ status: "IDLE", lastSyncAt: null });
  if (statuses.has("completed")) clauses.push({ status: "IDLE", lastSyncAt: { not: null } });
  return clauses.length ? { OR: clauses } : null;
}

/** resolveDeploymentOperationStatus, inverted: a linked command's status wins. */
function deploymentStatusWhere(statuses: ReadonlySet<OperationTaskStatus>): WhereClause | null {
  const commandStatuses = Object.values(CommandRequestStatus).filter((value) =>
    value === "PENDING_APPROVAL" ? statuses.has("pending") : statuses.has(mapOperationStatus(value)),
  );
  const ownStatus = rawStatusWhere(statuses, KNOWN_RAW_STATUSES, true);
  const clauses: WhereClause[] = [];
  if (ownStatus) clauses.push({ commandRequestId: null, ...ownStatus });
  if (commandStatuses.length) clauses.push({ commandRequest: { status: { in: commandStatuses } } });
  return clauses.length ? { OR: clauses } : null;
}

/**
 * A command a schedule dispatched is that schedule's execution: list it under
 * the schedule's name rather than as an anonymous command, and never list the
 * schedule definition itself (an enabled schedule is not a running task).
 */
function commandTaskOrigin(item: CommandTaskRow, bodyReadable: boolean) {
  const schedule = item.scheduledTaskRuns?.[0]?.scheduledTask;
  if (schedule) {
    return { id: `scheduled:${item.id}`, source: "scheduled" as const, title: schedule.name, href: "/scheduled-tasks" };
  }
  const titleHidden = !bodyReadable && isCommandDerivedTitle(item.title, item.command);
  return {
    id: `command:${item.id}`,
    source: "command" as const,
    title: titleHidden ? "" : item.title,
    ...(titleHidden ? { titleHidden: true } : {}),
    href: commandRequestHref(item.id),
  };
}

/** A sync job that has never run has no outcome yet; IDLE alone is not "completed". */
function syncJobOperationStatus(item: Pick<SyncJobTaskRow, "status" | "lastSyncAt">): OperationTaskStatus {
  if (item.status === "IDLE" && !item.lastSyncAt) return "pending";
  return mapOperationStatus(item.status);
}

function resolveDeploymentOperationStatus(item: DeploymentTaskRow): OperationTaskStatus {
  const commandStatus = item.commandRequest?.status;
  if (!commandStatus) return mapOperationStatus(item.status);
  if (commandStatus === "PENDING_APPROVAL") return "pending";
  return mapOperationStatus(commandStatus);
}

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** Which executor holds a command and when it last reported, in the reader's language. */
function formatWorkerProgress(input: { workerId?: string | null; workerHeartbeatAt?: Date | string | null; updatedAt?: Date | string | null }, t: Translate) {
  if (!input.workerId && !input.workerHeartbeatAt) return null;
  const heartbeat = input.workerHeartbeatAt ?? input.updatedAt;
  const worker = input.workerId ?? t("backend.operationTask.worker.unknown");
  return heartbeat
    ? t("backend.operationTask.worker.progress", { worker, heartbeat: new Date(heartbeat).toISOString() })
    : t("backend.operationTask.worker.progressNoHeartbeat", { worker });
}

function compactLogPreview(parts: Array<string | null | undefined>) {
  return parts
    .flatMap((part) => String(part ?? "").split(/\r?\n/))
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-3)
    .map((line) => line.length > 180 ? `${line.slice(0, 177)}...` : line);
}

const FOLDABLE_COMPLETED_JOB_TYPES = new Set(["alert.evaluate"]);

function normalizeStatusFilter(status: OperationTaskListFilters["status"]) {
  if (!status) return null;
  return new Set(Array.isArray(status) ? status : [status]);
}

function normalizeTaskTypeFilter(taskType: string | undefined) {
  const value = taskType?.trim();
  return value ? value : null;
}

function filterOperationTasks(tasks: OperationTask[], filters: OperationTaskListFilters) {
  const statuses = normalizeStatusFilter(filters.status);
  const taskType = normalizeTaskTypeFilter(filters.taskType);
  const needle = filters.q?.trim().toLowerCase() ?? "";
  return tasks.filter((task) => {
    if (statuses && !statuses.has(task.status)) return false;
    if (taskType && task.taskType !== taskType) return false;
    if (filters.awaitingApproval && task.rawStatus !== "PENDING_APPROVAL") return false;
    if (needle) {
      const haystack = [
        task.title,
        task.actor ?? "",
        task.taskType ?? "",
        task.source,
        task.sourceId,
        task.progress ?? "",
        ...(task.targetEvidence ?? []).map((target) => target.label),
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(needle)) return false;
    }
    return true;
  });
}

const attentionRank: Partial<Record<OperationTaskStatus, number>> = { failed: 0, running: 1, pending: 2 };

function sortOperationTasks(tasks: OperationTask[], sort: OperationTaskListSort | undefined) {
  return tasks.sort((a, b) => {
    if (sort === "attention") {
      const rankA = attentionRank[a.status] ?? 3;
      const rankB = attentionRank[b.status] ?? 3;
      if (rankA !== rankB) return rankA - rankB;
    }
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  });
}

function summarizeOperationTaskSources(tasks: OperationTask[]): OperationTaskSourceSummary[] {
  const summary = new Map<OperationTaskSource, OperationTaskSourceSummary>();
  for (const task of tasks) {
    const item = summary.get(task.source) ?? { source: task.source, total: 0, attention: 0, failed: 0, running: 0, pending: 0 };
    item.total += 1;
    if (task.status === "failed") item.failed += 1;
    if (task.status === "running") item.running += 1;
    if (task.status === "pending") item.pending += 1;
    if (["failed", "running", "pending"].includes(task.status)) item.attention += 1;
    summary.set(task.source, item);
  }
  return Array.from(summary.values()).sort((a, b) => b.attention - a.attention || b.total - a.total || a.source.localeCompare(b.source));
}

function normalizeFailureReason(task: OperationTask, t: (key: string, vars?: Record<string, string | number>) => string) {
  const text = `${task.title} ${task.progress ?? ""}`.toLowerCase();
  if (/permission|denied|forbidden|unauthorized|401|403|权限|拒绝/.test(text)) return t("backend.operationTask.failure.authOrPermission");
  if (/timeout|timed out|超时|deadline/.test(text)) return t("backend.operationTask.failure.timeout");
  if (/no such file|not found|missing|不存在|未找到/.test(text)) return t("backend.operationTask.failure.fileOrResourceNotFound");
  if (/connect|network|econn|dns|socket|网络|连接/.test(text)) return t("backend.operationTask.failure.networkOrConnection");
  if (/smtp|email|mail|webhook|telegram|通知/.test(text)) return t("backend.operationTask.failure.notification");
  if (/backup|restore|备份|恢复/.test(text)) return t("backend.operationTask.failure.backupOrRestore");
  // The job type in the page's language ("ITSM 推送失败", not "itsm.outbound 失败").
  return task.taskType ? t("backend.operationTask.failure.taskTypeFailed", { taskType: getJobTypeLabel(t, task.taskType) }) : t("backend.operationTask.failure.sourceFailed", { source: t(`backend.operationTask.source.${task.source}`) });
}

function summarizeOperationTaskFailures(tasks: OperationTask[], t: (key: string, vars?: Record<string, string | number>) => string): OperationTaskFailureSummary[] {
  const summary = new Map<string, OperationTaskFailureSummary & { sourceSet: Set<OperationTaskSource> }>();
  for (const task of tasks) {
    if (task.status !== "failed") continue;
    const reason = normalizeFailureReason(task, t);
    const existing = summary.get(reason);
    if (!existing) {
      summary.set(reason, { reason, total: 1, sourceSet: new Set([task.source]), sources: [task.source], latestTaskId: task.id, latestTitle: task.title, latestAt: task.updatedAt });
      continue;
    }
    existing.total += 1;
    existing.sourceSet.add(task.source);
    if (new Date(task.updatedAt).getTime() > new Date(existing.latestAt).getTime()) {
      existing.latestTaskId = task.id;
      existing.latestTitle = task.title;
      existing.latestAt = task.updatedAt;
    }
  }
  return Array.from(summary.values())
    .map(({ sourceSet, ...item }) => ({ ...item, sources: Array.from(sourceSet).sort() }))
    .sort((a, b) => b.total - a.total || new Date(b.latestAt).getTime() - new Date(a.latestAt).getTime() || a.reason.localeCompare(b.reason));
}

/**
 * Caller identity is required, not optional: every `where` below is built from it,
 * and a missing session collapsed the team scope to `{}` — i.e. every tenant's
 * jobs, commands, downloads, backups and deployments in one list. The only
 * callers were the HTTP route and the page (both pass a session) plus tests.
 */
export type OperationTaskSessionScope = {
  userId: string;
  roles: import("@/lib/auth/rbac").RoleKey[];
  currentTeamId: string | null;
  permissions?: import("@/lib/auth/rbac").Permission[];
};

const STORAGE_CAPABILITY_BATCH_SIZE = 4_000;

/**
 * Evaluate read accessibility for a batch of download tasks/tuples using a
 * single chunked `getStorageAccessCapabilities` call instead of per-row queries.
 * Invalid/null relative paths are rejected before batching.
 */
async function evaluateDownloadTargetsReadable(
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

async function computeUnfilteredOperationTaskCounts(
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
  const commandOwnerWhere = scopedWhere("requesterId");
  const backupOwnerWhere = scopedWhere("createdBy");
  const deployOwnerWhere = scopedWhere("createdBy");
  const downloadOwnerWhere = {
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

export async function listOperationTaskResult(options: OperationTaskListOptions, session: OperationTaskSessionScope): Promise<OperationTaskListResult> {
  const configuredLimit = await getOperationTaskListLimit();
  const requestedLimit = options.limit ?? configuredLimit;
  // `Math.trunc` is not cosmetic: `limit` becomes Prisma `take`, which rejects a
  // fractional row count. Callers other than the HTTP route (which validates
  // `.int()`) pass this straight through.
  const limit = Math.trunc(
    Math.min(Math.max(Number.isFinite(requestedLimit) ? requestedLimit : configuredLimit, 1), configuredLimit),
  );
  const locale = await getServerLocale();
  const t = await serviceT(locale);
  const teamScope = teamWhere(session);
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
    ownerField: string,
    statusWhere: (statuses: ReadonlySet<OperationTaskStatus>) => WhereClause | null,
    extraWhere: WhereClause | null,
    run: (where: WhereClause) => Promise<T[]>,
  ): Promise<T[]> {
    if (extraWhere === null) return [];
    const merged = new Map<string, T>();
    for (const statuses of statusPasses) {
      const status = statuses ? statusWhere(statuses) : {};
      if (status === null) continue;
      const parts = [scopedWhere(ownerField), status, extraWhere].filter((part) => Object.keys(part).length > 0);
      for (const row of await run(parts.length <= 1 ? (parts[0] ?? {}) : { AND: parts })) merged.set(row.id, row);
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
  async function readJobs(where: WhereClause) {
    const visible = new Map<string, JobTaskRow>();
    let cursor: string | undefined;
    do {
      const rows = await prisma.job.findMany({ where, ...paging(cursor),
        include: { creator: { select: { username: true, displayName: true } }, _count: { select: { events: true } } } });
      for (const row of rows) {
        if (row.type === "archive-extraction-intent") continue;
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
  const canCreateCommands = !session || sessionHasPermission(session, "command:create");
  const canReadCommands = !session || sessionHasPermission(session, "command:read");
  const canReadBody = (requesterId: string | null | undefined) =>
    !session || canReadCommandBody(session.userId, requesterId === undefined ? session.userId : requesterId, canApproveCommands);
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

  const jobSearchWhere: WhereClause = !ci || "job".includes(needleLower)
    ? {}
    : { OR: [{ id: ci }, { title: ci }, { type: ci }, { progress: ci }, { errorMessage: ci }, { creator: creatorCi }] };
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
  const readStorage = awaitingApproval
    ? null
    : (sessionHasPermission(session, "storage:read") ? untypedWhere : null);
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
  const readBackups = awaitingApproval
    ? null
    : (!session || sessionHasPermission(session, "backup:read") ? mergeWhere(typedWhere, backupSearchWhere) : null);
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
  const canReadStorage = sessionHasPermission(session, "storage:read");
  const canReadBackups = !session || sessionHasPermission(session, "backup:read");
  const canViewStorageConnection = !session || sessionHasPermission(session, "storage:manage-node");
  const [jobs, commandRows, downloads, syncJobs, backups, deployments, unfilteredCounts] = await Promise.all([
    fetchSource("createdBy", (statuses) => rawStatusWhere(statuses, Object.values(JobStatus), false), readJobsWhere, readJobs),
    fetchSource("requesterId", (statuses) => rawStatusWhere(statuses, Object.values(CommandRequestStatus), false), readCommands, (where) =>
      prisma.commandRequest.findMany({ where, take: limit, orderBy: { createdAt: "desc" }, include: commandTaskInclude(session) })),
    fetchSource("createdBy", statuses => rawStatusWhere(statuses, Object.values(DownloadTaskStatus), false), readDownloadsWhere, where =>
      pageVisible(cursor => prisma.downloadTask.findMany({
        where: { ...where, server: serverTeamWhere(session) }, ...paging(cursor),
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
      prisma.backupRecord.findMany({ where, take: limit, orderBy: { createdAt: "desc" }, include: { creator: { select: { username: true, displayName: true } } } })),
    fetchSource("createdBy", deploymentStatusWhere, readDeployments, (where) =>
      prisma.deploymentRun.findMany({ where, take: limit, orderBy: { createdAt: "desc" }, include: { creator: { select: { username: true, displayName: true } }, template: { select: { name: true } }, commandRequest: { select: { status: true, workerId: true, workerHeartbeatAt: true, updatedAt: true } } } })),
    computeUnfilteredOperationTaskCounts(session, scopedWhere, {
      canReadCommands,
      canReadStorage,
      canReadBackups,
      canReadDeployments,
    }),
  ]);

  // Whose text each command carries: its requester, except a deployment rollback
  // someone else started, whose text is the deployment author's (resolveCommandBodyOwners).
  const bodyOwners = session ? await resolveCommandBodyOwners(commandRows) : new Map<string, string | null>();
  const canReadCommandText = (item: CommandTaskRow) =>
    canReadBody(bodyOwners.has(item.id) ? bodyOwners.get(item.id) : item.requesterId);
  // An all-customer administrator can see a transferred server, but its output
  // belongs outside the original customer's command view after the transfer.
  const scopedCommands = commandRows.map(item => {
    const allowDetails = canReadServers && canReadCommandText(item);
    return {
      ...item,
      targets: allowDetails ? (item.targets ?? []).filter(target => target.server.teamId === item.teamId) : [],
      executionLogs: allowDetails ? (item.executionLogs ?? []) : [],
    };
  });
  const [commands, targetOutputTails] = await Promise.all([
    canReadServers ? withVisibleCommandLogs(scopedCommands, session) : Promise.resolve(scopedCommands),
    canReadServers
      ? fetchTargetOutputTails(scopedCommands.flatMap(item => item.targets.map(target => target.id)), session)
      : Promise.resolve(new Map<string, OutputTail>()),
  ]);

  // A queued or running playbook run can be stopped from here by whoever may run playbooks.
  const activePlaybookJobIds = sessionHasPermission(session, "playbook:run")
    ? jobs.filter((job) => job.type === "playbook.run" && (job.status === "PENDING" || job.status === "RUNNING")).map((job) => job.id)
    : [];
  const playbookRunByJobId = new Map<string, { id: string; playbookId: string }>();
  if (activePlaybookJobIds.length > 0 && typeof prisma.playbookRun?.findMany === "function") {
    const runs = await prisma.playbookRun.findMany({
      where: { jobId: { in: activePlaybookJobIds }, status: { in: ["queued", "running"] }, ...playbookTeamWhere(session) },
      select: { id: true, playbookId: true, jobId: true },
    });
    for (const run of Array.isArray(runs) ? runs : []) {
      if (run.jobId) playbookRunByJobId.set(run.jobId, { id: run.id, playbookId: run.playbookId });
    }
  }

  const tasks: OperationTask[] = [
    ...jobs.map((item: JobTaskRow) => ({
      id: `job:${item.id}`,
      source: "job" as const,
      sourceId: item.id,
      title: item.title,
      status: mapOperationStatus(item.status),
      createdAt: toIso(item.createdAt),
      updatedAt: toIso(item.updatedAt),
      actor: actorName(item.creator),
      progress: item.progress ?? item.errorMessage,
      logPreview: compactLogPreview([item.progress, item.errorMessage]),
      workerId: item.workerId,
      workerHeartbeatAt: item.workerHeartbeatAt ? toIso(item.workerHeartbeatAt) : null,
      taskType: item.type,
      eventCount: item._count?.events ?? 0,
      ...(item.foldedCount ? { foldedCount: item.foldedCount } : {}),
      ...(playbookRunByJobId.has(item.id) ? { playbookRun: playbookRunByJobId.get(item.id)! } : {}),
    })),
    ...commands.map((item: CommandTaskRow) => {
      const bodyReadable = canReadCommands && canReadCommandText(item);
      const canCancel = !session
        ? ["PENDING_APPROVAL", "APPROVED", "RUNNING"].includes(item.status)
        : mayCancelCommandRequest(session, { status: item.status, requesterId: item.requesterId });
      return {
        ...commandTaskOrigin(item, bodyReadable),
        sourceId: item.id,
        commandRequestId: item.id,
        status: mapOperationStatus(item.status),
        rawStatus: item.status,
        riskLevel: item.riskLevel ?? null,
        origin: item.origin ?? null,
        canInspectCommand: bodyReadable,
        canCancelCommand: canCancel,
        canRerunCommand: canCreateCommands && bodyReadable,
        createdAt: toIso(item.createdAt),
        updatedAt: toIso(item.updatedAt),
        actor: actorName(item.requester),
        targetEvidence: item.targets.map((target) => ({
          id: target.id,
          label: target.server.name,
          executionChannel: target.executionChannel,
          fallbackReason: target.fallbackReason,
          outcomeUnknown: target.outcomeUnknown,
          succeededAt: target.status === "COMPLETED" && !target.outcomeUnknown && target.finishedAt
            ? toIso(target.finishedAt) : null,
        })),
        progress: formatWorkerProgress(item, t),
        logPreview: compactLogPreview([
          item.executionLogs.slice(0, 2).map((log) => log.summary).join("\n"),
          item.targets
            .map((target) => {
              const tail = targetOutputTails.get(target.id);
              return [
                maskCommandOutput(tail?.stdout ?? null, 1_000),
                maskCommandOutput(tail?.stderr ?? null, 1_000),
              ].filter(Boolean).join("\n");
            })
            .join("\n"),
          formatWorkerProgress(item, t),
        ]),
        workerId: item.workerId,
        workerHeartbeatAt: item.workerHeartbeatAt ? toIso(item.workerHeartbeatAt) : null,
      };
    }),
    ...downloads.map((item) => ({
      id: `download:${item.id}`,
      source: "download" as const,
      sourceId: item.id,
      title: item.fileName || item.url,
      status: mapOperationStatus(item.status),
      createdAt: toIso(item.createdAt),
      updatedAt: toIso(item.updatedAt),
      actor: actorName(item.creator),
      progress: item.progress,
      logPreview: compactLogPreview([item.progress, canViewStorageConnection ? item.targetPath : `/${taskTargetRelativePath({ targetPath: item.targetPath, server: { storageNode: resolveTaskDrive(item).server.storageNode } }) ?? ""}`]),
      href: "/downloads",
    })),
    ...syncJobs.map((item: SyncJobTaskRow) => ({
      id: `sync:${item.id}`,
      source: "sync" as const,
      sourceId: item.id,
      title: item.name,
      status: syncJobOperationStatus(item),
      createdAt: toIso(item.createdAt),
      updatedAt: toIso(item.updatedAt),
      actor: actorName(item.creator),
      progress: item.lastSyncResult,
      logPreview: compactLogPreview([item.lastSyncResult]),
      href: "/files",
    })),
    ...backups.map((item: BackupTaskRow) => ({
      id: `backup:${item.id}`,
      source: "backup" as const,
      sourceId: item.id,
      title: `${item.type} backup`,
      taskType: item.type,
      status: mapOperationStatus(item.status),
      createdAt: toIso(item.createdAt),
      updatedAt: toIso(item.updatedAt),
      actor: actorName(item.creator),
      progress: item.filePath,
      logPreview: compactLogPreview([item.filePath]),
      href: "/backups",
    })),
    ...deployments.map((item: DeploymentTaskRow) => ({
      id: `deployment:${item.id}`,
      source: "deployment" as const,
      sourceId: item.id,
      commandRequestId: item.commandRequestId ?? null,
      // The deployment row stands for its command (see NOT_A_DEPLOYMENT_COMMAND), so it offers what the command
      // row did. GET /api/commands/[id] still decides what of the command this reader may see.
      ...(item.commandRequestId && item.commandRequest ? {
        canInspectCommand: canReadCommands,
        canCancelCommand: canReadCommands && mayCancelCommandRequest(session, { status: item.commandRequest.status, requesterId: item.createdBy }),
      } : {}),
      title: item.template.name,
      status: resolveDeploymentOperationStatus(item),
      rawStatus: item.commandRequest?.status ?? item.status,
      createdAt: toIso(item.createdAt),
      updatedAt: toIso(item.updatedAt),
      actor: actorName(item.creator),
      progress: item.commandRequest ? formatWorkerProgress(item.commandRequest, t) : null,
      logPreview: compactLogPreview([item.commandRequest ? formatWorkerProgress(item.commandRequest, t) : null]),
      workerId: item.commandRequest?.workerId ?? null,
      workerHeartbeatAt: item.commandRequest?.workerHeartbeatAt ? toIso(item.commandRequest.workerHeartbeatAt) : null,
      href: deploymentRunHref(item.id),
    })),
  ];

  const filteredTasks = sortOperationTasks(filterOperationTasks(tasks, options), options.sort)
    .slice(0, limit);
  const counts: OperationTaskCounts = unfilteredCounts ?? {
    all: tasks.length,
    running: tasks.filter((task) => task.status === "running").length,
    awaitingApproval: tasks.filter((task) => task.rawStatus === "PENDING_APPROVAL").length,
    failed: tasks.filter((task) => task.status === "failed").length,
  };
  return {
    // A job's progress and failure are sentences its worker stored: said in the reader's language. The
    // failure groups are read from the stored text, so they do not depend on the reader.
    tasks: filteredTasks.map((task) => task.source === "job"
      ? { ...task, progress: localizeStoredText(task.progress, locale), logPreview: task.logPreview?.map((line) => localizeStoredSentence(line, locale)) }
      : task),
    counts,
    sourceSummary: summarizeOperationTaskSources(filteredTasks),
    failureSummary: summarizeOperationTaskFailures(filteredTasks, t),
  };
}
