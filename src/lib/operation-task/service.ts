import { taskTargetRelativePath } from "@/lib/downloads/route-helpers";
import type { Prisma } from "@prisma/client";

import { playbookTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { mayCancelCommandRequest } from "@/lib/command/review-scope";
import { isCommandDerivedTitle } from "@/lib/audit/command-title";
import { canReadCommandBody, resolveCommandBodyOwners, withVisibleCommandLogs } from "@/lib/command/visibility";
import { fetchTargetOutputTails, type OutputTail } from "@/lib/command/target-output";
import { maskCommandOutput } from "@/lib/command/output-masker";
import { resolveTaskDrive } from "@/lib/downloads/destination";
import { actorName } from "@/lib/ticket/timeline";
import { prisma } from "@/lib/db";
import { getOperationTaskListLimit } from "@/lib/settings/runtime";
import { serviceT } from "@/lib/i18n/service-locale";
import { getServerLocale } from "@/lib/i18n/server-locale-cookie";
import { localizeStoredSentence, localizeStoredText, localizeStructuredText } from "@/lib/i18n/stored-sentences";
import { getJobTypeLabel } from "@/lib/i18n/domain-labels";
import { commandRequestHref, deploymentRunHref } from "@/lib/ui/deep-links";
import { mapOperationStatus } from "./counts";
import {
  normalizeStatusFilter, normalizeTaskTypeFilter, readOperationTaskSources, type CommandTaskRow, type JobTaskRow,
} from "./list-sources";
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

type SyncJobTaskRow = Prisma.SyncJobGetPayload<{ include: { creator: { select: { username: true; displayName: true } } } }>;
type BackupTaskRow = Prisma.BackupRecordGetPayload<{ include: { creator: { select: { username: true; displayName: true } } } }>;
type DeploymentTaskRow = Prisma.DeploymentRunGetPayload<{ include: { creator: { select: { username: true; displayName: true } }; template: { select: { name: true } }; commandRequest: { select: { status: true; workerId: true; workerHeartbeatAt: true; updatedAt: true } } } }>;

function toIso(value: Date | string | null | undefined) {
  return value ? new Date(value).toISOString() : new Date(0).toISOString();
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

function shortenLogLine(line: string) {
  return line.length > 180 ? `${line.slice(0, 177)}...` : line;
}

function previewLines(parts: Array<string | null | undefined>) {
  return parts
    .flatMap((part) => String(part ?? "").split(/\r?\n/))
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-3);
}

function compactLogPreview(parts: Array<string | null | undefined>) {
  return previewLines(parts).map(shortenLogLine);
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

export type OperationTaskSessionScope = TeamSession;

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
  const { jobs, commandRows, downloads, syncJobs, backups, deployments, unfilteredCounts,
    canReadCommands, canReadServers, canApproveCommands } = await readOperationTaskSources(options, session, limit);
  const canCreateCommands = !session || sessionHasPermission(session, "command:create");
  const canReadBody = (requesterId: string | null | undefined) =>
    !session || canReadCommandBody(session.userId, requesterId === undefined ? session.userId : requesterId, canApproveCommands);
  const canViewStorageConnection = !session || sessionHasPermission(session, "storage:manage-node");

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
      logPreview: previewLines([item.progress, item.errorMessage]),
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
  const jobLogLine = (line: string) => {
    // Clipping the envelope first would break the JSON. Plain rows retain their original clipping order.
    const structured = localizeStructuredText(line, locale);
    return structured === null ? localizeStoredSentence(shortenLogLine(line), locale) : shortenLogLine(structured);
  };
  return {
    // A job's progress and failure are sentences its worker stored: said in the reader's language. The
    // failure groups are read from the stored text, so they do not depend on the reader.
    tasks: filteredTasks.map((task) => task.source === "job"
      ? { ...task, progress: localizeStoredText(task.progress, locale), logPreview: task.logPreview?.map(jobLogLine) }
      : task),
    counts,
    sourceSummary: summarizeOperationTaskSources(filteredTasks),
    failureSummary: summarizeOperationTaskFailures(filteredTasks, t),
  };
}
