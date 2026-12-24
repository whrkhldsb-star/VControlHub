import type { TeamSession } from "@/lib/auth/team-scope";
import { getOperationTaskListLimit } from "@/lib/settings/runtime";
import { serviceT } from "@/lib/i18n/service-locale";
import { getServerLocale } from "@/lib/i18n/server-locale-cookie";
import { localizeStoredSentence, localizeStoredText, localizeStructuredText } from "@/lib/i18n/stored-sentences";
import type { TFn } from "@/lib/i18n/core";
import { getJobTypeLabel, getOperationTaskTitle, getTaskTypeLabel } from "@/lib/i18n/domain-labels";
import { normalizeStatusFilter, normalizeTaskTypeFilter, readOperationTaskSources } from "./list-sources";
import { projectOperationTasks, shortenLogLine } from "./list-projection";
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

/**
 * The sources' own queries answer most of this before their limit; here the rows are held to it as the reader sees them.
 * A search finds what stands on the page and nothing else: a title that is withheld must not be told by trying words.
 */
function filterOperationTasks(tasks: OperationTask[], filters: OperationTaskListFilters, t: TFn) {
  const statuses = normalizeStatusFilter(filters.status);
  const taskType = normalizeTaskTypeFilter(filters.taskType);
  const needle = filters.q?.trim().toLowerCase() ?? "";
  return tasks.filter((task) => {
    if (statuses && !statuses.has(task.status)) return false;
    if (taskType && task.taskType !== taskType) return false;
    if (filters.awaitingApproval && task.rawStatus !== "PENDING_APPROVAL") return false;
    if (filters.origin && (task.source === "deployment" ? filters.origin !== "DEPLOYMENT" : task.origin !== filters.origin)) return false;
    if (needle && ![
      task.title, getOperationTaskTitle(t, task), task.actor, task.apiToken?.name, task.taskType, task.taskType && getTaskTypeLabel(t, task.taskType),
      task.source, t(`backend.operationTask.source.${task.source}`), task.sourceId, task.progress, ...(task.targetEvidence ?? []).map((target) => target.label),
    ].join("\n").toLowerCase().includes(needle)) return false;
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
  if (/smtp|email|mail|webhook|telegram|wechat|pushplus|server酱|\bqq\b|通知/.test(text)) return t("backend.operationTask.failure.notification");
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
  const sources = await readOperationTaskSources(options, session, limit, t);
  const tasks = await projectOperationTasks(sources, session);
  const { unfilteredCounts } = sources;

  const filteredTasks = sortOperationTasks(filterOperationTasks(tasks, options, t), options.sort)
    .slice(0, limit);
  const counts: OperationTaskCounts = unfilteredCounts ?? {
    all: tasks.length,
    running: tasks.filter((task) => task.status === "running").length,
    awaitingApproval: tasks.filter((task) => task.rawStatus === "PENDING_APPROVAL").length,
    failed: tasks.filter((task) => task.status === "failed").length,
    rejected: tasks.filter((task) => task.status === "rejected").length,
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
