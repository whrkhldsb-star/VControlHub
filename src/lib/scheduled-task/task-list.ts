import { sessionHasPermission } from "@/lib/auth/authorization";
import type { TeamSession } from "@/lib/auth/team-scope";
import { classifyCommandRiskForTargets } from "@/lib/command/risk-classifier";
import type { Locale } from "@/lib/i18n/core";
import { localizeStoredText } from "@/lib/i18n/stored-sentences";
import { describeCron } from "./describe-cron";
import { firstRunFailures } from "@/lib/command";
import { listRecentScheduledTaskRuns, listScheduledTasks, scheduledTargetSystems } from "./task-queries";
import { canReadScheduledTaskBody, projectScheduledTask } from "./visibility";

/** Tasks in one page of the list. One more is read to learn whether another page follows. */
export const SCHEDULED_TASK_PAGE_SIZE = 200;

/** The reader's language: its locale for stored sentences and the interface wording of that locale. */
type ListLanguage = { locale: Locale; t: (key: string, vars?: Record<string, string | number>) => string };

/**
 * One page of the task list as this reader may see it, in JSON-safe rows. The page paints its first 200 tasks from
 * it and GET /api/scheduled-tasks refreshes and continues that list from it: neither adds anything to a row.
 */
export async function listScheduledTaskPage(session: TeamSession, { locale, t }: ListLanguage, offset = 0) {
  const rows = await listScheduledTasks(SCHEDULED_TASK_PAGE_SIZE + 1, session, offset);
  const page = rows.slice(0, SCHEDULED_TASK_PAGE_SIZE);
  const canReadServers = sessionHasPermission(session, "server:read");
  // Runs are listed only for a reader who may see what the task runs: their requests carry its output.
  const readable = page.filter(task => canReadScheduledTaskBody(task, session));
  const recentRuns = await listRecentScheduledTaskRuns(readable.map(task => task.id), session);
  const failures = await firstRunFailures(page.flatMap(task => {
    const latest = recentRuns[task.id]?.[0];
    // A newer, pre-dispatch failure may already have replaced the previous command's result.
    return latest?.status === "FAILED" && latest.dispatchedAt.getTime() === task.lastRunAt?.getTime()
      ? [latest.commandRequestId] : [];
  }), session);
  const systems = await scheduledTargetSystems(readable);
  // What "Run now" weighs before it asks: the command's risk on the servers it runs on. Left out where the
  // reader may not see the command.
  const riskOf = (task: (typeof page)[number]) => {
    if (!readable.includes(task)) return null;
    const known = task.serverIds.map(id => systems.get(id));
    return classifyCommandRiskForTargets(task.command, known.length ? known : [task.expectedOperatingSystem]);
  };
  const tasks = page.map(row => ({ row: projectScheduledTask(row, session), risk: riskOf(row) })).map(({ row: task, risk }) => ({
    id: task.id,
    name: task.name,
    cronExpression: task.cronExpression,
    cronDescription: task.scheduleType === "ONCE"
      ? t("scheduledTasks.schedule.once")
      : describeCron(task.cronExpression, t) ?? task.cronExpression,
    scheduleType: task.scheduleType,
    runAt: task.runAt?.toISOString() ?? null,
    canReadBody: canReadScheduledTaskBody(task, session),
    command: task.command,
    reason: task.reason,
    plan: task.plan,
    verificationCommand: task.verificationCommand,
    rollbackCommand: task.rollbackCommand,
    approvalRequired: task.approvalRequired,
    riskLevel: risk?.level ?? null,
    /** `<level>.<cause>`, the gravest first. */
    riskReasons: risk?.reasons ?? [],
    source: task.source,
    templateId: task.templateId,
    status: task.status,
    serverIds: canReadServers ? task.serverIds : [],
    targets: canReadServers ? task.targets : [],
    lastRunAt: task.lastRunAt?.toISOString() ?? null,
    nextRunAt: task.nextRunAt?.toISOString() ?? null,
    lastResult: localizeStoredText(task.lastResult, locale),
    latestFailure: failures.get(recentRuns[task.id]?.[0]?.commandRequestId ?? "") ?? null,
    runCount: task.runCount,
    recentRuns: (recentRuns[task.id] ?? []).map(run => ({
      id: run.id,
      commandRequestId: run.commandRequestId,
      status: run.status,
      manual: run.manual,
      creatorName: run.creatorName,
      triggeredBy: run.triggeredBy,
      dispatchedAt: run.dispatchedAt.toISOString(),
      completedAt: run.completedAt?.toISOString() ?? null,
    })),
    createdAt: task.createdAt.toISOString(),
    // Only the name: whatever else the query comes to load about the author stays on the server.
    creator: task.creator ? { username: task.creator.username, displayName: task.creator.displayName } : null,
  }));
  return { tasks, hasMore: rows.length > page.length };
}

export type ScheduledTaskListPage = Awaited<ReturnType<typeof listScheduledTaskPage>>;
/** A task as the list holds it. */
export type ScheduledTaskListRow = ScheduledTaskListPage["tasks"][number];
