/**
 * Serverless hosted-AI query handlers (no SSH / no bound serverId).
 *
 * Schedule changes are confirmed cards (hosted-cron.ts), never a query here.
 */

import { Prisma, type CommandTemplate } from "@prisma/client";
import { shiftAppTimeZoneDay } from "@/lib/datetime/time-zone";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import type { KnowledgeBudget } from "./knowledge";
import type { SessionPayload } from "@/lib/auth/session";
import { activeCustomerTeamWhere, rawActiveCustomerScope, seesAllCustomers, serverTeamWhere } from "@/lib/auth/team-scope";
import { redactTemplateBody } from "@/lib/command-template/visibility";
import { prisma } from "@/lib/db";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { diagnosisInput, serverInput } from "@/lib/operations/inputs";
import { localizeStoredText } from "@/lib/i18n/stored-sentences";
import { projectScheduledTask } from "@/lib/scheduled-task/visibility";
import { readCommandResult, readRecentTasks } from "./hosted-activity";

export type SafeActionResult = { success: boolean; data: unknown; error?: string };

type TeamScope = (Pick<SessionPayload, "userId" | "roles" | "currentTeamId"> & Partial<Pick<SessionPayload, "permissions">>) | null;

/** Customer-scoped records need a session to scope them; nothing is listed without one. */
function scopeRequired(locale: Locale) {
  return { success: false as const, data: null, error: t("backend.team.activeTeamRequired", locale) };
}

function periodToSince(periodRaw: unknown, now: Date): { since: Date; period: string } {
  const period = typeof periodRaw === "string" ? periodRaw.trim().toLowerCase() : "today";
  if (period === "24h") return { since: new Date(now.getTime() - 86_400_000), period };
  if (period === "7d" || period === "7days" || period === "week") {
    return { since: shiftAppTimeZoneDay(now, -6), period: "7d" };
  }
  if (period === "30d" || period === "30days" || period === "month") {
    return { since: shiftAppTimeZoneDay(now, -29), period: "30d" };
  }
  return { since: shiftAppTimeZoneDay(now, 0), period: "today" };
}

async function searchHostedKnowledge(
  params: Record<string, unknown>,
  scope: NonNullable<TeamScope>,
  budget?: KnowledgeBudget,
): Promise<SafeActionResult> {
  const query = typeof params.query === "string" ? params.query : "";
  const knowledgeBaseId =
    typeof params.knowledgeBaseId === "string" ? params.knowledgeBaseId : undefined;
  const limitRaw = params.limit;
  const limit =
    typeof limitRaw === "number"
      ? limitRaw
      : typeof limitRaw === "string"
        ? Number(limitRaw)
        : 5;
  const { searchKnowledge } = await import("./knowledge");
  const hits = await searchKnowledge({
    query,
    budget,
    knowledgeBaseId,
    limit: Number.isFinite(limit) ? Math.max(1, Math.min(8, Math.trunc(limit))) : 5,
    session: scope,
  });
  return {
    success: true,
    data: {
      hits: hits.map((h) => ({
        // Recorded so a replay of this result can re-check that the viewer may still read the knowledge base.
        knowledgeBaseId: h.knowledgeBaseId,
        knowledgeBase: h.knowledgeBaseName,
        document: h.documentTitle,
        chunkIndex: h.chunkIndex,
        score: h.score,
        excerpt: Array.from(h.content).slice(0, 1200).join(""),
      })),
      count: hits.length,
    },
  };
}

type QueryAction = { actionType: string; params: Record<string, unknown> };

async function readHostedServer(action: QueryAction, scope: NonNullable<TeamScope>, locale: Locale): Promise<SafeActionResult> {
  const { readScope: _receipt, ...params } = action.params;
  const diagnosis = action.actionType === "get_server_diagnosis";
  const input = (diagnosis ? diagnosisInput : serverInput).safeParse(params);
  if (!input.success) return { success: false, data: null, error: t("backend.ai.invalidActionParameters", locale) };
  const { findServer, serverSnapshot } = await import("@/lib/operations/server-inventory");
  try {
    const server = await findServer(scope, input.data.server);
    if (diagnosis) {
      const { getServerDiagnosis } = await import("@/lib/server/diagnosis");
      const hours = "hours" in input.data && typeof input.data.hours === "number" ? input.data.hours : undefined;
      return { success: true, data: await getServerDiagnosis(scope, server.id, hours) };
    }
    const data = await serverSnapshot(scope, server);
    return { success: true, data: { ...data, serverId: server.id } };
  } catch (error) {
    // A failed name lookup must not copy candidate names or ids into an unbound chat turn.
    if (!(error instanceof ValidationError || error instanceof NotFoundError)) throw error;
    return { success: false, data: null, error: t("backend.ai.serverNotFound", locale) };
  }
}

async function listHostedServers(action: QueryAction, scope: TeamScope): Promise<SafeActionResult> {
  const visible = scope ? serverTeamWhere(scope) : { teamId: null };
  const query = typeof action.params.query === "string" ? action.params.query.trim() : "";
  const contains = escapeLikeLiteral(query);
  const servers = await prisma.server.findMany({
    where: query ? { AND: [visible, { OR: [
      { id: query },
      { name: { contains, mode: "insensitive" } },
      { host: { contains, mode: "insensitive" } },
    ] }] } : visible,
    orderBy: [{ enabled: "desc" }, { name: "asc" }],
    // The OS and management mode tell the model which tools a server supports (Windows: Agent-only).
    select: { id: true, name: true, host: true, port: true, username: true, enabled: true, operatingSystem: true, managementMode: true },
    take: 500,
  });
  if (scope && action.params.includeMetrics === true) {
    const { withInventoryMetrics } = await import("@/lib/operations/server-inventory");
    return { success: true, data: { servers: await withInventoryMetrics(scope, servers) } };
  }
  return { success: true, data: { servers } };
}

/**
 * Handle a serverless query action. Returns null when the actionType is not
 * one of the serverless queries (caller falls through to SSH execution).
 */
export async function executeServerlessQuery(
  action: QueryAction,
  scope: TeamScope,
  locale: Locale = "zh",
  budget?: KnowledgeBudget,
): Promise<SafeActionResult | null> {
  if (action.actionType === "list_recent_tasks") {
    return scope ? readRecentTasks(action.params, scope) : scopeRequired(locale);
  }
  if (action.actionType === "get_command_result") {
    return scope ? readCommandResult(action.params, scope, locale) : scopeRequired(locale);
  }
  if (action.actionType === "search_knowledge") {
    if (!scope) return scopeRequired(locale);
    return searchHostedKnowledge(action.params, scope, budget);
  }

  if (action.actionType === "get_server_snapshot" || action.actionType === "get_server_diagnosis") {
    return scope ? readHostedServer(action, scope, locale) : scopeRequired(locale);
  }
  if (action.actionType === "list_servers") return listHostedServers(action, scope);

  if (action.actionType === "list_backups") {
    const typeFilter =
      typeof action.params.type === "string" && action.params.type.trim()
        ? action.params.type.trim().toUpperCase()
        : undefined;
    const statusFilter =
      typeof action.params.status === "string" && action.params.status.trim()
        ? action.params.status.trim().toUpperCase()
        : undefined;
    const records = await prisma.backupRecord.findMany({
      where: {
        ...(scope ? activeCustomerTeamWhere(scope) : { teamId: null }),
        ...(typeFilter ? { type: typeFilter } : {}),
        ...(statusFilter ? { status: statusFilter } : {}),
      },
      orderBy: { createdAt: "desc" },
      take: 50,
      select: {
        id: true,
        type: true,
        status: true,
        note: true,
        fileSize: true,
        createdAt: true,
        completedAt: true,
        errorMessage: true,
      },
    });
    return {
      success: true,
      data: {
        backups: records.map((r) => ({
          id: r.id,
          type: r.type,
          status: r.status,
          note: r.note,
          fileSize: r.fileSize ?? null,
          createdAt: r.createdAt.toISOString(),
          completedAt: r.completedAt?.toISOString() ?? null,
          errorMessage: localizeStoredText(r.errorMessage, locale),
        })),
        count: records.length,
      },
    };
  }

  if (action.actionType === "query_traffic") {
    if (!scope) return scopeRequired(locale);
    const asOf = new Date();
    const { since, period } = periodToSince(action.params.period, asOf);
    const serverPredicate = { server: serverTeamWhere(scope) };
    const where = {
      sampledAt: { gte: since, lte: asOf },
      ...(seesAllCustomers(scope)
        ? { OR: [{ serverId: null }, serverPredicate] }
        : serverPredicate),
    };
    // The whole period, computed by the database. The average used to be taken over the newest 2,000 samples:
    // on a fleet that writes that many in an hour or two, "7d" and "30d" answered with the last hour's average.
    const [groups, latest] = await Promise.all([
      prisma.trafficSnapshot.groupBy({ by: ["serverId"], where, _sum: { rxRateBps: true, txRateBps: true }, _count: { _all: true } }),
      prisma.trafficSnapshot.findFirst({
        where,
        orderBy: { sampledAt: "desc" },
        select: { source: true, serverId: true, iface: true, rxRateBps: true, txRateBps: true, sampledAt: true },
      }),
    ]);
    // Take provenance from the very rows that produced the sums. A separate inventory or DISTINCT
    // lookup could miss a contributor if samples or grants changed between the queries.
    const sampleCount = groups.reduce((sum, group) => sum + group._count._all, 0);
    return {
      success: true,
      data: {
        period,
        sampleCount,
        contributingServerIds: groups.flatMap(group => group.serverId ? [group.serverId] : []),
        averageRxBps: sampleCount ? Math.round(groups.reduce((sum, group) => sum + (group._sum.rxRateBps ?? 0), 0) / sampleCount) : 0,
        averageTxBps: sampleCount ? Math.round(groups.reduce((sum, group) => sum + (group._sum.txRateBps ?? 0), 0) / sampleCount) : 0,
        latest: latest
          ? {
              source: latest.source,
              serverId: latest.serverId,
              iface: latest.iface,
              rxRateBps: latest.rxRateBps,
              txRateBps: latest.txRateBps,
              sampledAt: latest.sampledAt.toISOString(),
            }
          : null,
        note: sampleCount === 0
          ? t("backend.ai.noTrafficSamplesInPeriod", locale)
          : undefined,
      },
    };
  }

  if (action.actionType === "list_scheduled_tasks") {
    if (!scope) return scopeRequired(locale);
    const { listScheduledTasks } = await import("@/lib/scheduled-task/service");
    const tasks = await listScheduledTasks(50, scope);
    return {
      success: true,
      data: {
        // The schedule page's projection: another creator's last result (command output) is blanked for a
        // viewer who may not read that task's body. The creator is recorded so a replay re-projects it.
        tasks: tasks.map((task) => projectScheduledTask(task, scope, locale)).map((task) => ({
          id: task.id,
          name: task.name,
          cronExpression: task.cronExpression,
      ...(task.scheduleType ? { scheduleType: task.scheduleType } : {}),
      ...(task.runAt ? { runAt: task.runAt.toISOString() } : {}),
      ...(typeof task.approvalRequired === "boolean" ? { approvalRequired: task.approvalRequired } : {}),
      ...(task.source ? { source: task.source } : {}),
          status: task.status,
          nextRunAt: task.nextRunAt?.toISOString?.() ?? task.nextRunAt ?? null,
          lastRunAt: task.lastRunAt?.toISOString?.() ?? task.lastRunAt ?? null,
          lastResult: task.lastResult?.slice(0, 200) ?? null,
          createdById: task.createdById ?? null,
        })),
        count: tasks.length,
      },
    };
  }

  if (action.actionType === "list_command_templates") {
    if (!scope) return scopeRequired(locale);
    const { seedBuiltinTemplates } = await import("@/lib/command-template/service");
    await seedBuiltinTemplates();
    const query = typeof action.params.query === "string" ? action.params.query.trim() : "";
    const pattern = `%${escapeLikeLiteral(query)}%`;
    const tenant = rawActiveCustomerScope(scope, Prisma.sql`c."teamId"`);
    const match = query ? Prisma.sql`AND (c.name ILIKE ${pattern} OR c.description ILIKE ${pattern}
      OR EXISTS (SELECT 1 FROM unnest(c.tags) AS tag WHERE tag ILIKE ${pattern}))` : Prisma.empty;
    const filtered = await prisma.$queryRaw<CommandTemplate[]>`
      SELECT c.* FROM command_templates c
      WHERE (c."isBuiltin" OR (c."teamId" IS NOT NULL AND ${tenant})) ${match}
      ORDER BY c."isBuiltin" DESC, c.name, c.id LIMIT 100`;
    return {
      success: true,
      data: {
        // Another author's command and rollback bodies are read only by their author or a command approver, as
        // on the templates page. The author is recorded so a replay re-projects the body for the viewer then.
        templates: filtered.map((template) => redactTemplateBody(template, scope)).map((template) => ({
          id: template.id,
          name: template.name,
          description: template.description,
          command: template.command,
          rollbackCommand: template.rollbackCommand,
          variables: template.variables,
          tags: template.tags,
          isBuiltin: template.isBuiltin,
          createdById: template.createdById ?? null,
        })),
        count: filtered.length,
      },
    };
  }

  return null;
}
