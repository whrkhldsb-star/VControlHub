import { type Locale } from "@/lib/i18n/core";
import { localizeStoredText } from "@/lib/i18n/stored-sentences";
import { taskTargetRelativePath } from "@/lib/downloads/route-helpers";
import type { Prisma } from "@prisma/client";

import { activeCustomerTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { mayCancelCommandRequest } from "@/lib/command/review-scope";
import { isCommandDerivedTitle, resolveCommandBodyOwners } from "@/lib/audit/command-title";
import { canReadCommandBody, withVisibleCommandLogs } from "@/lib/command/visibility";
import { fetchTargetOutputTails, type OutputTail } from "@/lib/command/target-output";
import { isOutcomeUnknown } from "@/lib/command/dispatch-evidence";
import { compareTargetGroups, summarizeTargets } from "@/lib/command/target-summary";
import { maskCommandOutput } from "@/lib/command/output-masker";
import { readCommandApiToken } from "@/lib/command/policy-evidence";
import { actorName } from "@/lib/format/actor-name";
import { withoutDownloadUrls } from "@/lib/text/download-source";
import { prisma } from "@/lib/db";
import { commandRequestHref, deploymentRunHref } from "@/lib/ui/deep-links";
import { mapOperationStatus } from "./counts";
import { backupLinks, downloadProgress } from "./detail-visibility";
import type { readOperationTaskSources, CommandTaskRow, JobTaskRow } from "./list-sources";
import type { OperationTask, OperationTaskStatus } from "./dto";

type Sources = Awaited<ReturnType<typeof readOperationTaskSources>>;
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

/** How many of a command's targets its row names; the summary counts them all. */
const SHOWN_TARGETS = 3;
type CommandTarget = CommandTaskRow["targets"][number];

/** Failed targets first, then what still runs; the ones that went well last. */
function shownTargets(targets: CommandTarget[], needle: string) {
  const ordered = targets.sort(compareTargetGroups);
  const preview = ordered.slice(0, SHOWN_TARGETS);
  // The final search checks exactly what the row discloses. Reserve one slot
  // for a matching server even when three earlier targets failed.
  if (needle && ordered.length > SHOWN_TARGETS) {
    const match = ordered.find(target => target.server.name.toLowerCase().includes(needle));
    if (match && !preview.includes(match)) preview[SHOWN_TARGETS - 1] = match;
  }
  return preview;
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

function taskMessage(value: string | null, locale: Locale, download: boolean) {
  const text = localizeStoredText(value, locale);
  return download && text ? withoutDownloadUrls(text) : text;
}

function jobMessages(item: JobTaskRow, locale: Locale) {
  const download = item.type === "download.execute";
  const progress = taskMessage(item.progress, locale, download);
  const error = taskMessage(item.errorMessage, locale, download);
  return {
    title: download ? withoutDownloadUrls(item.title) : item.title,
    progress: item.status === "FAILED" ? error || progress : progress || error,
    logPreview: compactLogPreview([progress, error]),
  };
}

/** The output a row quotes: of the servers where the command failed when it did, else of the ones shown. */
function quotedOutput(targets: CommandTarget[], tails: Map<string, OutputTail>) {
  const failed = targets.filter((target) => target.status === "FAILED");
  return (failed.length ? failed : targets).flatMap((target) => {
    const tail = tails.get(target.id);
    return [maskCommandOutput(tail?.stdout ?? null, 1_000), maskCommandOutput(tail?.stderr ?? null, 1_000)];
  }).filter((text) => text?.trim()).join("\n");
}

async function projectCommands(
  { commandRows, canReadCommands, canReadServers, canApproveCommands }: Sources,
  session: TeamSession,
  needle: string,
): Promise<OperationTask[]> {
  const canCreateCommands = !session || sessionHasPermission(session, "command:create");
  const canReadBody = (requesterId: string | null | undefined) =>
    !session || canReadCommandBody(session.userId, requesterId === undefined ? session.userId : requesterId, canApproveCommands);
  // Whose text each command carries: its requester, except a deployment rollback
  // someone else started, whose text is the deployment author's (resolveCommandBodyOwners).
  const bodyOwners = session ? await resolveCommandBodyOwners(commandRows) : new Map<string, string | null>();
  const canReadCommandText = (item: CommandTaskRow) =>
    canReadBody(bodyOwners.has(item.id) ? bodyOwners.get(item.id) : item.requesterId);
  // An all-customer administrator can see a transferred server, but its output
  // belongs outside the original customer's command view after the transfer.
  const scopedCommands = commandRows.map(item => {
    const allowDetails = canReadServers && canReadCommandText(item);
    const targets = allowDetails ? (item.targets ?? []).filter(target => target.server.teamId === item.teamId) : [];
    return {
      ...item,
      targetSummary: summarizeTargets(targets),
      targets: shownTargets(targets, needle),
      executionLogs: allowDetails ? (item.executionLogs ?? []) : [],
    };
  });
  const [commands, targetOutputTails] = await Promise.all([
    canReadServers ? withVisibleCommandLogs(scopedCommands, session) : Promise.resolve(scopedCommands),
    canReadServers
      ? fetchTargetOutputTails(scopedCommands.flatMap(item => item.targets.map(target => target.id)), session)
      : Promise.resolve(new Map<string, OutputTail>()),
  ]);

  return commands.map((item) => {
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
      apiToken: readCommandApiToken(item.policyEvidence),
      canInspectCommand: bodyReadable,
      canCancelCommand: canCancel,
      canRerunCommand: canCreateCommands && bodyReadable,
      createdAt: toIso(item.createdAt),
      updatedAt: toIso(item.updatedAt),
      actor: actorName(item.requester),
      targetEvidence: item.targets.map((target) => ({
        id: target.id,
        serverId: target.server.id,
        label: target.server.name,
        status: target.status,
        exitCode: target.exitCode,
        fallbackReason: target.fallbackReason,
        outcomeUnknown: isOutcomeUnknown(target),
        finishedAt: target.finishedAt ? toIso(target.finishedAt) : null,
      })),
      targetSummary: item.targetSummary,
      logPreview: compactLogPreview([quotedOutput(item.targets, targetOutputTails)
        || item.executionLogs.slice(0, 2).map((log) => log.summary).join("\n")]),
      workerId: item.workerId,
      workerHeartbeatAt: item.workerHeartbeatAt ? toIso(item.workerHeartbeatAt) : null,
    };
  });
}

async function projectJobs({ jobs }: Sources, session: TeamSession, locale: Locale): Promise<OperationTask[]> {
  // A queued or running playbook run can be stopped from here by whoever may run playbooks.
  const activePlaybookJobIds = sessionHasPermission(session, "playbook:run")
    ? jobs.filter((job) => job.type === "playbook.run" && (job.status === "PENDING" || job.status === "RUNNING")).map((job) => job.id)
    : [];
  const playbookRunByJobId = new Map<string, { id: string; playbookId: string }>();
  if (activePlaybookJobIds.length > 0) {
    const runs = await prisma.playbookRun.findMany({
      where: { jobId: { in: activePlaybookJobIds }, status: { in: ["queued", "running"] }, ...activeCustomerTeamWhere(session) },
      select: { id: true, playbookId: true, jobId: true },
    });
    for (const run of runs) {
      if (run.jobId) playbookRunByJobId.set(run.jobId, { id: run.id, playbookId: run.playbookId });
    }
  }

  return jobs.map((item: JobTaskRow) => ({
    id: `job:${item.id}`,
    source: "job" as const,
    sourceId: item.id,
    ...jobMessages(item, locale),
    status: mapOperationStatus(item.status),
    createdAt: toIso(item.createdAt),
    updatedAt: toIso(item.updatedAt),
    actor: actorName(item.creator),
    ...item.sourceLinks,
    workerId: item.workerId,
    workerHeartbeatAt: item.workerHeartbeatAt ? toIso(item.workerHeartbeatAt) : null,
    taskType: item.type,
    eventCount: item._count?.events ?? 0,
    ...(item.foldedCount ? { foldedCount: item.foldedCount } : {}),
    ...(playbookRunByJobId.has(item.id) ? { playbookRun: playbookRunByJobId.get(item.id)! } : {}),
  }));
}

export async function projectOperationTasks(sources: Sources, session: TeamSession, locale: Locale, needle: string): Promise<OperationTask[]> {
  const { downloads, syncJobs, backups, deployments, canReadCommands } = sources;
  const canViewStorageConnection = !session || sessionHasPermission(session, "storage:manage-node");
  const commands = await projectCommands(sources, session, needle);
  const jobs = await projectJobs(sources, session, locale);
  return [
    ...jobs,
    ...commands,
    ...downloads.map((item) => ({
      id: `download:${item.id}`,
      source: "download" as const,
      sourceId: item.id,
      title: item.fileName ? withoutDownloadUrls(item.fileName) : item.id,
      status: mapOperationStatus(item.status),
      createdAt: toIso(item.createdAt),
      updatedAt: toIso(item.updatedAt),
      actor: actorName(item.creator),
      progress: taskMessage(item.status === "FAILED" && item.errorMessage ? item.errorMessage : downloadProgress(item), locale, true),
      logPreview: compactLogPreview([taskMessage(item.progress, locale, true),
        canViewStorageConnection ? item.targetPath : `/${taskTargetRelativePath(item) ?? ""}`]),
      ...item.sourceLinks,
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
      progress: item.status === "FAILED" ? localizeStoredText(item.errorMessage, locale) : item.filePath,
      logPreview: compactLogPreview([item.filePath]),
      ...backupLinks(session, item),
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
      workerId: item.commandRequest?.workerId ?? null,
      workerHeartbeatAt: item.commandRequest?.workerHeartbeatAt ? toIso(item.commandRequest.workerHeartbeatAt) : null,
      href: deploymentRunHref(item.id),
    })),
  ];
}
