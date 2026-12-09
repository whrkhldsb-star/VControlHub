import { NextResponse } from "next/server";
import { z } from "zod";

import { auditUserAction } from "@/lib/audit/service";
import { requestLocale, withApiRoute } from "@/lib/http/api-guard";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { idQuerySchema, parseSearchParams } from "@/lib/http/parse-search-params";
import { ValidationError } from "@/lib/errors";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { getServerLocale, t } from "@/lib/i18n/translations";
import {
  createScheduledTask,
  deleteScheduledTask,
  listRecentScheduledTaskRuns,
  listScheduledTasks,
  retryScheduledTask,
  toggleScheduledTask,
  updateScheduledTask,
} from "@/lib/scheduled-task/service";
import { createCommandSchema } from "@/lib/command/schema";
import { canReadScheduledTaskBody, projectScheduledTask } from "@/lib/scheduled-task/visibility";
import { describeCron } from "@/lib/scheduled-task/describe-cron";
import { localizeStoredText } from "@/lib/i18n/stored-sentences";
import { zonedDateTimeToDate } from "@/lib/datetime/time-zone";

const runAtSchema = z.string().transform(value => {
  if (/(?:Z|[+-]\d\d:?\d\d)$/i.test(value)) return new Date(value);
  try { return zonedDateTimeToDate(value); } catch { return new Date(NaN); }
}).pipe(z.date());

// The limits of the command request each run creates (createCommandSchema): a reason over 500 or a command over
// 10,000 characters was accepted here and failed at every run. The title ("Scheduled task retry: <name>") is cut
// to fit where it is built (commandRequestTitle), so a name of any accepted length runs.
const scheduledTaskPostSchema = z.object({
  name: z.string().min(1).max(100),
  scheduleType: z.enum(["CRON", "ONCE"]).optional(),
  runAt: runAtSchema.optional(),
  cron: z.string().min(1).max(120).optional(),
  command: createCommandSchema.shape.command,
  serverId: z.string().min(1).optional(),
  description: z.string().max(500).optional(),
  cronExpression: z.string().min(1).max(120).optional(),
  reason: z.string().max(500).optional(),
  serverIds: z.array(z.string()).optional(),
  plan: z.string().max(10000).optional(),
  verificationCommand: z.string().max(10000).optional(),
  rollbackCommand: z.string().max(10000).optional(),
  approvalRequired: z.boolean().optional(),
  templateId: z.string().min(1).nullable().optional(),
});

const scheduledTaskPatchSchema = z.object({
  id: z.string().optional(),
  toggleId: z.string().optional(),
  retryId: z.string().optional(),
  name: z.string().min(1).max(100).optional(),
  cron: z.string().max(120).optional(),
  cronExpression: z.string().max(120).optional(),
  command: createCommandSchema.shape.command.optional(),
  serverId: z.string().optional(),
  serverIds: z.array(z.string()).optional(),
  reason: z.string().max(500).optional(),
  description: z.string().max(500).optional(),
  status: z.enum(["ACTIVE", "PAUSED", "DISABLED"]).optional(),
  scheduleType: z.enum(["CRON", "ONCE"]).optional(),
  runAt: runAtSchema.nullable().optional(),
  plan: z.string().max(10000).optional(),
  verificationCommand: z.string().max(10000).optional(),
  rollbackCommand: z.string().max(10000).optional(),
  approvalRequired: z.boolean().optional(),
  templateId: z.string().min(1).nullable().optional(),
});

export const dynamic = "force-dynamic";

type ScheduledTaskAuditPayload = {
  id?: string;
  name?: string;
  cronExpression?: string;
  serverIds?: string[];
  status?: string;
};

function auditScheduledTaskDetail(task: ScheduledTaskAuditPayload) {
  return {
    taskId: task.id ?? null,
    name: task.name ?? null,
    cronExpression: task.cronExpression ?? null,
    serverCount: task.serverIds?.length ?? 0,
    status: task.status ?? null,
  };
}

export async function GET(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "command:read",
      optionalTokenPermissions: ["server:read", "command:approve"],
      rateLimit: GENERAL_READ_LIMIT,
      errorMessage: t("api.serverError", await requestLocale(request)),
    },
    async ({ session }) => {
      const locale = await requestLocale(request);
      const canReadServers = sessionHasPermission(session, "server:read");
      const tasks = await listScheduledTasks(200, session);
      // Runs are listed only for a reader who may see what the task runs: their requests carry its output.
      const readableIds = tasks.filter(task => canReadScheduledTaskBody(task, session)).map(task => task.id);
      const recentRuns = await listRecentScheduledTaskRuns(readableIds, session);
      const serialized = tasks.map(task => projectScheduledTask(task, session)).map((task) => ({
        id: task.id,
        name: task.name,
        cronExpression: task.cronExpression,
    cronDescription: task.scheduleType === "ONCE"
      ? t("scheduledTasks.schedule.once", locale)
      : describeCron(task.cronExpression, (key, vars) => t(key, locale, vars)) ?? task.cronExpression,
    scheduleType: task.scheduleType,
    runAt: task.runAt?.toISOString() ?? null,
        command: task.command,
        reason: task.reason,
    plan: task.plan,
    verificationCommand: task.verificationCommand,
    rollbackCommand: task.rollbackCommand,
    approvalRequired: task.approvalRequired,
    source: task.source,
    templateId: task.templateId,
        status: task.status,
        serverIds: canReadServers ? task.serverIds : [],
        lastRunAt: task.lastRunAt?.toISOString() ?? null,
        nextRunAt: task.nextRunAt?.toISOString() ?? null,
        lastResult: localizeStoredText(task.lastResult, locale),
        runCount: task.runCount,
        recentRuns: (recentRuns[task.id] ?? []).map((run) => ({
          id: run.id,
          commandRequestId: run.commandRequestId,
          status: run.status,
          manual: run.manual,
          dispatchedAt: run.dispatchedAt.toISOString(),
          completedAt: run.completedAt?.toISOString() ?? null,
        })),
        createdAt: task.createdAt.toISOString(),
        creator: task.creator,
      }));
      return NextResponse.json({ tasks: serialized });
    },
  );
}

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "command:create",
      optionalTokenPermissions: ["command:read", "command:approve", "command:execute"],
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: scheduledTaskPostSchema,
      errorStatus: 400,
      errorMessage: t("api.creationFailed", await requestLocale(request)),
    },
    async ({ session, body: data }) => {
      const locale = await getServerLocale();
    const cronExpression = data.cronExpression ?? data.cron;
    // What is missing is said here, in the caller's language and about the field it concerns. As refinements of
    // the schema these were fixed Chinese text for every caller, and a one-time task without a run time was told
    // to fill in the Cron expression.
    if (data.scheduleType === "ONCE" ? !data.runAt : !cronExpression)
        throw new ValidationError(t(data.scheduleType === "ONCE" ? "backend.scheduled-task.futureOnce" : "api.cronRequired", locale));
    const serverIds = data.serverIds?.length ? data.serverIds : data.serverId ? [data.serverId] : [];
    if (serverIds.length === 0)
        throw new ValidationError(t("backend.scheduled-task.atLeastOneTargetServer", locale));
    if (data.approvalRequired === false && (!sessionHasPermission(session, "command:approve") || !sessionHasPermission(session, "command:execute"))) {
      throw new ValidationError(t("backend.scheduled-task.unattendedRequiresApprover", locale));
    }
    if (data.approvalRequired === false) {
      const [{ getScopedApprovalPolicies }, { decideCommandApproval }, { classifyCommandRiskForTargets }, { maySelfReviewCommands }, { prisma }] = await Promise.all([
        import("@/lib/command/approval-policy-settings"),
        import("@/lib/command/approval-policy"),
        import("@/lib/command/risk-classifier"),
        import("@/lib/command/review-scope"),
        import("@/lib/db"),
      ]);
      const [resolution, targetRows] = await Promise.all([
        getScopedApprovalPolicies({ serverIds, fresh: true }),
        prisma.server.findMany({ where: { id: { in: serverIds } }, select: { operatingSystem: true } }),
      ]);
      const policies = resolution.policies;
      const assessment = classifyCommandRiskForTargets(
        data.command ?? "",
        targetRows.map((row) => row.operatingSystem),
      );
      const decision = decideCommandApproval({
        policies,
        origin: "SCHEDULED_TASK",
        riskLevel: assessment.level,
        denylisted: assessment.denylisted,
        submitterMayExecute: true,
        requestedReview: false,
      });
      if (
        policies.commandApprovalPolicy === "always" ||
        (decision.requiresApproval && !maySelfReviewCommands(session, policies.commandSelfReview))
      ) {
        throw new ValidationError(t("backend.scheduled-task.unattendedRequiresApprover", locale));
      }
    }
      const task = await createScheduledTask(
        {
          name: data.name,
          cronExpression,
      scheduleType: data.scheduleType,
      runAt: data.runAt,
          command: data.command,
          reason: data.reason ?? data.description,
          serverIds,
          createdById: session.userId,
      plan: data.plan,
      verificationCommand: data.verificationCommand,
      rollbackCommand: data.rollbackCommand,
      approvalRequired: data.approvalRequired,
      templateId: data.templateId,
        },
        session,
      );
      await auditUserAction(
        session.userId,
        "scheduled_task.create",
        auditScheduledTaskDetail(task), undefined, session.currentTeamId);
      return NextResponse.json({ task: projectScheduledTask(task, session) });
    },
  );
}

export async function PATCH(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "command:create",
      optionalTokenPermissions: ["command:read", "command:approve", "command:execute"],
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: scheduledTaskPatchSchema,
      errorStatus: 400,
      errorMessage: t("api.updateFailed", await requestLocale(request)),
    },
    async ({ session, body: data }) => {
      const locale = await getServerLocale();
      if (data.toggleId) {
        const result = await toggleScheduledTask(data.toggleId, session);
        await auditUserAction(
          session.userId,
          "scheduled_task.toggle",
          auditScheduledTaskDetail(result), undefined, session.currentTeamId);
        return NextResponse.json({ task: projectScheduledTask(result, session) });
      }
      if (data.retryId) {
        const result = await retryScheduledTask(data.retryId, session);
        await auditUserAction(
          session.userId,
          "scheduled_task.retry",
          auditScheduledTaskDetail(result), undefined, session.currentTeamId);
        return NextResponse.json({ task: projectScheduledTask(result, session) });
      }
    if (!data.id)
        throw new ValidationError(t("api.missingTaskId", locale));
    if (data.approvalRequired === false && !sessionHasPermission(session, "command:approve")) {
      throw new ValidationError(t("backend.scheduled-task.disableApprovalRequiresApprover", locale));
    }
      const result = await updateScheduledTask(
        data.id,
        {
          name: data.name,
          cronExpression: data.cronExpression ?? data.cron,
          command: data.command,
          reason: data.reason ?? data.description,
          serverIds: data.serverIds ?? (data.serverId ? [data.serverId] : undefined),
      status: data.status,
      scheduleType: data.scheduleType,
      runAt: data.runAt,
      plan: data.plan,
      verificationCommand: data.verificationCommand,
      rollbackCommand: data.rollbackCommand,
      approvalRequired: data.approvalRequired,
      templateId: data.templateId,
        },
        session,
      );
      await auditUserAction(
        session.userId,
        "scheduled_task.update",
        auditScheduledTaskDetail(result), undefined, session.currentTeamId);
      return NextResponse.json({ task: projectScheduledTask(result, session) });
    },
  );
}

export async function DELETE(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "command:create",
      optionalTokenPermissions: ["command:execute"],
      rateLimit: GENERAL_WRITE_LIMIT,
      errorStatus: 400,
      errorMessage: t("api.deleteFailed", await requestLocale(request)),
    },
    async ({ session }) => {
      const { id } = parseSearchParams(request, idQuerySchema);
      const deleted = await deleteScheduledTask(id, session);
      await auditUserAction(
        session.userId,
        "scheduled_task.delete",
        auditScheduledTaskDetail(deleted),
        "WARNING",
        session.currentTeamId,
      );
      return NextResponse.json({ success: true });
    },
  );
}
